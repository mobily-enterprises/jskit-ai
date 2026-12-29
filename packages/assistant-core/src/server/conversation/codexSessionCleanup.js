import { normalizeText } from "@jskit-ai/kernel/shared/support/normalize";

/**
 * Cleanup of the run and provider owners. The application keeps
 * its authority and storage projections; all native coordination stays here:
 * one closure per session key (shared with the runtime lifecycle, which drains
 * them on shutdown) and the private record of which closures are restricted.
 * @param {object} dependencies
 * @param {(sessionId: string) => string} dependencies.namespace
 * @param {import("./codexRuntimeLifecycle.js").CodexRunOwner} dependencies.runOwner
 * @param {import("./codexProviderOwner.js").CodexProviderSessions | null} dependencies.providerSessions
 * @param {Map<string, Promise<unknown>> | undefined} dependencies.sessionClosures
 * @param {ReturnType<typeof import("./codexRunJournal.js").createCodexRunJournal>} dependencies.journal
 * @param {object} dependencies.conversations
 * @param {import("./codexRuntimeLifecycle.js").CodexDebugLog} dependencies.debugLog
 * @param {(error: unknown) => unknown} dependencies.debugError
 */
export function createCodexSessionCleanup({ namespace, runOwner, providerSessions, sessionClosures,
  journal, conversations, debugLog, debugError }) {
  const providerOwner = providerSessions?.owner;
  const restrictedClosures = new WeakSet();

  async function closeSession(sessionId, cleanup) {
    const normalizedSessionId = normalizeText(sessionId);
    const sessionKey = cleanup.sessionKey;
    let pending = sessionClosures.get(sessionKey);
    while (pending) {
      const pendingIsRestricted = restrictedClosures.has(pending);
      if (cleanup.restricted && !pendingIsRestricted) {
        await pending.catch(() => null);
        pending = sessionClosures.get(sessionKey);
        continue;
      }
      if (!cleanup.restricted && pendingIsRestricted) {
        await cleanup.assertPublicAccess();
      }
      return pending;
    }
    const closing = (async () => {
      await providerOwner.drainThreadEnvironmentTasks(sessionKey);
      journal.clearSessionRecoveryTimers(normalizedSessionId);
      const prepareFailed = (error) => {
        debugLog("appServerRuntime.closeSession.prepare.error", {
          error: debugError(error),
          sessionId: normalizedSessionId
        });
        return error;
      };
      let prepared = null;
      let session = null;
      try {
        prepared = await cleanup.read();
        session = prepared.session;
      } catch (error) {
        throw prepareFailed(error);
      }
      // Live work stops first, through the connections that observe it.
      await conversations.closeCodexAppServerConversations(normalizedSessionId);
      const { exitFailure } = await providerOwner.releaseSession(sessionKey, {
        sessionId: normalizedSessionId,
        runOwner,
        get changeover() { return cleanup.changeover; },
        preserveProcessExitProof: cleanup.preserveProcessExitProof,
        get requireStopped() { return cleanup.requireStopped; },
        session
      });
      await prepared.complete(exitFailure);
    })();
    sessionClosures.set(sessionKey, closing);
    if (cleanup.restricted) {
      restrictedClosures.add(closing);
    }
    try {
      return await closing;
    } finally {
      if (sessionClosures.get(sessionKey) === closing) {
        sessionClosures.delete(sessionKey);
      }
    }
  }

  async function closeProject(input = {}) {
    const sessionNamespacePrefix = namespace("");
    const conversationFailures = [];
    for (const sessionKey of [...conversations.codexAppServerConversations.keys()]) {
      if (!sessionKey.startsWith(sessionNamespacePrefix)) {
        continue;
      }
      const sessionId = sessionKey.slice(sessionNamespacePrefix.length);
      try {
        await conversations.closeCodexAppServerConversations(sessionId);
      } catch (error) {
        conversationFailures.push({
          code: normalizeText(error?.code),
          error: normalizeText(error?.message || error),
          retryable: error?.retryable !== false,
          sessionId
        });
      }
    }
    // Every provider of the project's sessions stops, including one a
    // Temporary chat or a read borrowed and no Main thread names.
    const stopped = await providerOwner.stopProvidersForProject(input, {
      managed: providerSessions.managed,
      keyFields: providerSessions.keyFields,
      sessionKeyPrefix: sessionNamespacePrefix
    });
    const failed = [...conversationFailures, ...stopped.failed];
    return {
      ...stopped,
      failed,
      ok: failed.length === 0
    };
  }

  return Object.freeze({
    closeSession,
    closeProject
  });
}
