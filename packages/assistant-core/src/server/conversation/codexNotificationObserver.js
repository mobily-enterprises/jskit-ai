import { codexAppServerSteerFailure, codexAppServerTurnStatusIsActive, codexAppServerTurnStatusIsSuccessfulComplete, codexAppServerTurnStatusIsProviderFailure, CODEX_APP_SERVER_AGENT_RUN_ID, CODEX_AGENT_PROVIDER, CODEX_APP_SERVER_RUN_STATE } from "./codexTurnState.js";
import { codexAppServerProviderConnectionGeneration } from "./codexModelCatalog.js";
import {
  codexAppServerAssistantItemText,
  codexAppServerNotificationEvent,
  codexAppServerNotificationEventType,
  codexAppServerNotificationEventPayload,
  codexAppServerNotificationItem,
  classifyCodexAppServerEvent,
  codexAppServerNotificationParams,
  codexAppServerNotificationThreadId,
  codexAppServerNotificationTurnId,
  codexAppServerNotificationTurnStatus,
  codexAppServerNotificationError,
  codexAppServerContextRefreshReason,
  codexAppServerNotificationUsageLimitExceeded,
  codexAppServerUserMessageText
} from "./codexEvents.js";
import { normalizeText } from "@jskit-ai/kernel/shared/support/normalize";
import { isCodexBackgroundCommand } from "./codexProviderTurns.js";
import { runAfterCompaction } from "./afterCompaction.js";

/**
 * Native notification routing, goal updates and provider-generation subscriptions. Ordering belongs to the
 * notification queue; state belongs to the operation owners.
 * @param {object} dependencies
 * @param {import("./codexRunJournal.js").CodexRunJournal} dependencies.journal
 * @param {import("./codexTurnRecovery.js").CodexTurnRecovery} dependencies.recovery
 * @param {import("./codexThreadStatus.js").CodexThreadStatus} dependencies.threadStatus
 * @param {import("./codexOutput.js").CodexAppServerOutput} dependencies.output
 * @param {import("./codexMessageDelivery.js").CodexAppServerMessageDelivery} dependencies.delivery
 * @param {import("./codexNotificationQueue.js").CodexAppServerNotificationQueue} dependencies.notificationQueue
 * @param {import("./codexTurn.js").CodexSessionNamespace} dependencies.namespace
 * @param {import("./codexTurn.js").CodexCreateRuntime} dependencies.createRuntime
 * @param {import("./codexTurn.js").CodexCreateStore} dependencies.createStore
 * @param {import("./codexTurn.js").CodexPublish} dependencies.publish
 * @param {import("./codexTurn.js").CodexCaptureContext} dependencies.captureContext
 * @param {import("./codexTurn.js").CodexDebugLog} dependencies.debugLog
 * @param {(kind: string, details: object) => Promise<unknown>} dependencies.onNotificationSignal
 * @param {import("./codexTurn.js").CodexAgentRunTurnStateReader} dependencies.turnStateFromAgentRun
 * @param {import("./codexTurn.js").CodexAfterCompaction} dependencies.afterCompaction The host's afterCompaction,
 *   called once per compaction Codex finishes in the tracked running turn.
 * @param {import("@jskit-ai/kernel/server/types").RuntimeLogger} dependencies.logger Where a failed afterCompaction
 *   (or its steer) is warned about.
 */
export function createCodexNotificationObserver({
  journal,
  recovery,
  threadStatus,
  output,
  delivery,
  notificationQueue,
  namespace,
  createRuntime,
  createStore,
  publish,
  captureContext,
  debugLog,
  onNotificationSignal,
  turnStateFromAgentRun,
  afterCompaction,
  logger
}) {
  const CODEX_APP_SERVER_GOAL_STATUSES = new Set([
    "active", "blocked", "budgetLimited", "complete", "paused", "usageLimited"
  ]);
  const codexAppServerEventSubscriptions = new Map();
  const codexAppServerAutomaticHookThreads = new Set();
  // Host notes steered into a turn after its compaction, by thread and turn, until Codex echoes each as a user item:
  // that echo is the application's note, not the person's message, so the conversation log does not record it.
  const codexAppServerHostNotes = new Map();

  function hostNoteKey(threadId = "", turnId = "") {
    return `${normalizeText(threadId)}\0${normalizeText(turnId)}`;
  }

  function forgetHostNote(key, note) {
    const notes = codexAppServerHostNotes.get(key) || [];
    const index = notes.indexOf(note);
    if (index >= 0) notes.splice(index, 1);
    if (!notes.length) codexAppServerHostNotes.delete(key);
    return index >= 0;
  }

  /** Whether this completed user item is Codex's echo of a host note steered into its turn; consumes the note. */
  function consumeHostNoteEcho(threadId = "", notification = {}) {
    const item = codexAppServerNotificationItem(notification);
    if (normalizeText(item?.type) !== "userMessage" || normalizeText(item?.clientId)) return false;
    return forgetHostNote(hostNoteKey(threadId, codexAppServerNotificationTurnId(notification)),
      normalizeText(codexAppServerUserMessageText(item)));
  }

  /**
   * Once Codex has finished compacting the tracked running turn, asks the host's afterCompaction for a note and steers
   * it into that same turn. It never waits for the host or the steer: notification processing goes on meanwhile.
   */
  async function afterCodexAppServerCompaction(sessionId, provider, threadId, notification) {
    const turnId = await journal.resolveTurnId(sessionId, threadId, codexAppServerNotificationTurnId(notification));
    const store = await createStore(sessionId);
    const turn = turnStateFromAgentRun(await output.readAgentRunForSession(store, sessionId) || {});
    if (!turnId || !turn.active || turn.state === "finalizing" || turn.threadId !== threadId || turn.turnId !== turnId) {
      return;
    }
    const item = codexAppServerNotificationItem(notification);
    const key = hostNoteKey(threadId, turnId);
    runAfterCompaction({
      afterCompaction,
      conversationId: sessionId,
      turnId,
      trigger: normalizeText(item?.trigger) || "auto",
      logger,
      async steer(note) {
        const text = normalizeText(note);
        codexAppServerHostNotes.set(key, [...codexAppServerHostNotes.get(key) || [], text]);
        try {
          const failure = codexAppServerSteerFailure(await provider.steerTurn(threadId, turnId, text));
          if (failure) throw new Error(failure.error);
        } catch (error) {
          forgetHostNote(key, text);
          throw error;
        }
      }
    }).catch(() => {});
  }

  function codexAppServerEventSubscriptionKey(providerKey = "", threadId = "") {
    return `${normalizeText(providerKey)}:${normalizeText(threadId)}`;
  }

  function codexAppServerEventSubscriptionIsCurrent(key = "", provider = null) {
    const record = codexAppServerEventSubscriptions.get(key);
    if (!record) {
      return false;
    }
    const providerGeneration = codexAppServerProviderConnectionGeneration(provider);
    return !providerGeneration || record.connectionGeneration === providerGeneration;
  }

  function unsubscribeCodexAppServerEventSubscription(key = "") {
    const record = codexAppServerEventSubscriptions.get(key);
    record?.unsubscribe();
    codexAppServerEventSubscriptions.delete(key);
  }

  // The thread's open background commands as Claude's turns report their tasks: the `background_tasks` diagnostic.
  function backgroundTasksDiagnostic(provider, threadId, nativeEvent) {
    return { type: "diagnostic", stage: "background_tasks", nativeEvent, threadId, ...provider.readBackgroundTasks(threadId) };
  }

  /** Publishes a thread's open background commands after a change no native event reports (a stop asked for). */
  function publishBackgroundTasks(sessionId, provider, threadId, nativeEvent) {
    return publish(normalizeText(sessionId), backgroundTasksDiagnostic(provider, normalizeText(threadId), nativeEvent));
  }

  function queueCodexAppServerReasoning(context, notification) {
    return notificationQueue.reasoning(context, notification, output.recordReasoningForSession);
  }

  function queueCodexAppServerStream(context, classification) {
    return notificationQueue.stream(context, classification, output.writeStream);
  }

  async function reconcileCodexAppServerGoalUpdated(
    sessionId = "",
    provider = null,
    threadId = "",
    notification = {}
  ) {
    const normalizedSessionId = normalizeText(sessionId);
    const normalizedThreadId = normalizeText(threadId);
    const notificationTurnId = codexAppServerNotificationTurnId(notification);
    const goalStatus = normalizeText(notification.params?.goal?.status);
    const goalCleared = notification.method === "thread/goal/cleared";
    const runtime = await createRuntime();
    let run = await output.readAgentRunForSession(
      runtime.store,
      normalizedSessionId
    );
    if (run?.providerStatus === "observation_lost") return { ok: true, processed: false, reason: "observation_lost" };
    const currentThreadId = normalizeText(run?.providerThreadId);
    if (currentThreadId && currentThreadId !== normalizedThreadId) {
      return { ok: true, processed: false, reason: "goal_thread_changed" };
    }
    if (
      (goalCleared || CODEX_APP_SERVER_GOAL_STATUSES.has(goalStatus)) &&
      (
        normalizeText(run?.providerGoalStatus) !== goalStatus ||
        normalizeText(run?.providerGoalThreadId) !== normalizedThreadId
      )
    ) {
      const updatedAt = new Date().toISOString();
      await runtime.store.writeAgentRunEvent(normalizedSessionId, CODEX_APP_SERVER_AGENT_RUN_ID, {
        event: {
          goalStatus,
          kind: "codex-app-server-goal-status-updated",
          message: "",
          providerThreadId: normalizedThreadId
        },
        patch: {
          ...(!run ? {
            provider: CODEX_AGENT_PROVIDER,
            providerInterface: "codex_app_server",
            providerThreadId: normalizedThreadId,
            state: CODEX_APP_SERVER_RUN_STATE.COMPLETED
          } : {}),
          providerGoalStatus: goalStatus,
          providerGoalThreadId: normalizedThreadId,
          providerGoalUpdatedAt: updatedAt
        }
      });
      run = await output.readAgentRunForSession(
        runtime.store,
        normalizedSessionId
      );
    }
    const turn = turnStateFromAgentRun(run || {});
    const alreadyFollowingGoalTurn = (
      goalStatus === "active" &&
      turn.active &&
      ["active", "finalizing"].includes(turn.state) &&
      turn.threadId === normalizedThreadId &&
      (!notificationTurnId || turn.turnId === notificationTurnId)
    );
    if (alreadyFollowingGoalTurn) {
      return {
        ok: true,
        processed: false,
        reason: "goal_turn_already_active"
      };
    }
    if (
      (goalCleared || CODEX_APP_SERVER_GOAL_STATUSES.has(goalStatus)) &&
      goalStatus !== "active" &&
      turn.state === "finalizing" &&
      turn.threadId === normalizedThreadId &&
      (!notificationTurnId || turn.turnId === notificationTurnId)
    ) {
      return recovery.recoverFinalizingTurn(
        normalizedSessionId,
        normalizedThreadId,
        turn.turnId,
        {
          status: turn.status || "completed"
        }
      );
    }
    return threadStatus.reconcileThreadStatus(
      normalizedSessionId,
      provider,
      normalizedThreadId,
      {
        observeLatestTurn: true,
        source: "goal_updated"
      }
    );
  }

  function subscribeCodexAppServerEvents(sessionId = "", provider = null, threadId = "", options = {}) {
    const normalizedSessionId = normalizeText(sessionId);
    const normalizedThreadId = normalizeText(threadId);
    if (!normalizedSessionId || !normalizedThreadId || !provider) {
      throw new Error("Codex thread observation requires a session, thread and provider subscription.");
    }
    const projectContext = captureContext();
    const sessionKey = namespace(normalizedSessionId);
    const providerKey = normalizeText(options.providerKey);
    const key = codexAppServerEventSubscriptionKey(providerKey, normalizedThreadId);
    const existing = codexAppServerEventSubscriptions.get(key);
    if (existing && codexAppServerEventSubscriptionIsCurrent(key, provider)) {
      return {
        ok: true,
        status: "alreadySubscribed"
      };
    }
    if (existing) {
      unsubscribeCodexAppServerEventSubscription(key);
    }
    // A new observer cannot confirm a previously active phase. Fresh native
    // events restore it; a stored phase alone must not animate activity.
    notificationQueue.run({ projectContext, provider, sessionId: normalizedSessionId, sessionKey }, async () => {
      const store = await createStore(normalizedSessionId);
      const run = await output.readAgentRunForSession(store, normalizedSessionId);
      if (!run?.providerPhase || run.providerThreadId !== normalizedThreadId) return;
      await recovery.markTurnActive(normalizedSessionId, {
        phase: "", requireTrackedTurn: true,
        threadId: normalizedThreadId, turnId: run.providerTurnId
      });
    });
    const onNotification = (notification = {}) => {
      const runProviderFailure = (context, turnId, status) => notificationQueue.run(context, () =>
        recovery.stopTurnWithProviderFailure(normalizedSessionId, normalizedThreadId, turnId, {
          error: codexAppServerNotificationError(notification),
          provider,
          status,
          usageLimitExceeded: codexAppServerNotificationUsageLimitExceeded(notification),
          deferFailureDetails: true
        }));
      const method = normalizeText(notification.method);
      if (method === "account/rateLimits/updated" || method === "account/updated") {
        notificationQueue.run({ method, projectContext, provider, sessionId: normalizedSessionId, sessionKey }, () =>
          publish(normalizedSessionId, { reason: "codex-plan-usage" }));
        return;
      }
      const notificationThreadId = codexAppServerNotificationThreadId(notification);
      if (notificationThreadId !== normalizedThreadId) {
        return;
      }
      const notificationContext = {
        method,
        projectContext,
        provider,
        sessionId: normalizedSessionId,
        sessionKey,
        threadId: normalizedThreadId,
        turnId: codexAppServerNotificationTurnId(notification)
      };
      // Anything Codex reports about a turn means it has started that turn, even before its answer to turn/start.
      journal.noteTurnReported(normalizedThreadId, notificationContext.turnId);
      if (["item/started", "item/completed"].includes(method) && isCodexBackgroundCommand(codexAppServerNotificationItem(notification))) {
        // The provider has applied this notification to its list; publish the list as it is now, in arrival order.
        const diagnostic = backgroundTasksDiagnostic(provider, normalizedThreadId, method);
        notificationQueue.run(notificationContext, () => publish(normalizedSessionId, diagnostic));
      }
      if (method === "thread/tokenUsage/updated") {
        notificationQueue.run(notificationContext, async () => {
          const store = await createStore(normalizedSessionId);
          return onNotificationSignal("usage", {
            store, sessionId: normalizedSessionId, threadId: normalizedThreadId, notification
          });
        });
      }
      const classification = classifyCodexAppServerEvent(notification);
      if (classification.kind === "provider_error" && classification.text &&
          codexAppServerNotificationParams(notification).willRetry !== true) {
        notificationQueue.run(notificationContext, async () => {
          return onNotificationSignal("provider_error", {
            sessionId: normalizedSessionId, threadId: normalizedThreadId, provider,
            turnId: await journal.resolveTurnId(normalizedSessionId, normalizedThreadId,
              codexAppServerNotificationTurnId(notification)),
            error: classification.text
          });
        });
      }
      if (classification.kind === "hook_prompt") {
        codexAppServerAutomaticHookThreads.add(normalizedThreadId);
        return;
      }
      if (method === "item/completed" && consumeHostNoteEcho(normalizedThreadId, notification)) return;
      // Automatic hook turns stay out of the visible conversation phase and output.
      const hookOwned = codexAppServerAutomaticHookThreads.has(normalizedThreadId);
      // In arrival order, before any of this item's writes are queued.
      for (const settled of hookOwned ? [] : output.observeTurnItem(normalizedSessionId, normalizedThreadId, notification)) {
        notificationQueue.run(notificationContext, () =>
          output.writeLiveProgress(normalizedSessionId, normalizedThreadId, settled, { settled: true }));
      }
      const contextRefreshReason = codexAppServerContextRefreshReason(notification);
      const itemType = codexAppServerNotificationItem(notification)?.type;
      const retrying = classification.phase === "retrying";
      if (!hookOwned &&
          (retrying || method === "item/started" || method === "item/completed" && ["contextCompaction", "reasoning"].includes(itemType))) {
        notificationQueue.run(notificationContext, async () => {
          const phase = retrying ? "retrying" : method === "item/started"
            ? ({ contextCompaction: "compacting", reasoning: "reasoning" })[itemType] || ""
            : "";
          const store = await createStore(normalizedSessionId);
          const run = await output.readAgentRunForSession(store, normalizedSessionId);
          if (normalizeText(run?.providerPhase) === phase) return;
          return recovery.markTurnActive(normalizedSessionId, {
            phase, requireTrackedTurn: true,
            threadId: normalizedThreadId,
            turnId: codexAppServerNotificationTurnId(notification)
          });
        });
      }
      if (method === "item/completed" && itemType === "contextCompaction") {
        notificationQueue.run(notificationContext, () =>
          afterCodexAppServerCompaction(normalizedSessionId, provider, normalizedThreadId, notification));
      }
      if (contextRefreshReason) {
        notificationQueue.run(notificationContext, () => {
          return onNotificationSignal("context_refresh", {
            sessionId: normalizedSessionId, threadId: normalizedThreadId,
            notification, reason: contextRefreshReason
          });
        });
      }
      if (method === "thread/goal/cleared") {
        notificationQueue.run(notificationContext, async () => {
          await reconcileCodexAppServerGoalUpdated(normalizedSessionId, provider, normalizedThreadId, notification);
          await publish(normalizedSessionId, { reason: "codex-goal", nativeGoal: { threadId: normalizedThreadId, goal: null } });
        });
        return;
      }
      if (method === "thread/goal/updated") {
        notificationQueue.run(notificationContext, async () => {
          await publish(normalizedSessionId, { reason: "codex-goal", nativeGoal: { threadId: normalizedThreadId, goal: notification.params.goal } });
          return reconcileCodexAppServerGoalUpdated(
            normalizedSessionId,
            provider,
            normalizedThreadId,
            notification
          );
        });
        return;
      }
      if (
        (method.startsWith("item/reasoning/") ||
          method === "item/completed" && codexAppServerNotificationItem(notification)?.type === "reasoning") &&
        !hookOwned
      ) {
        queueCodexAppServerReasoning(notificationContext, notification);
      }
      if (["assistant_started", "assistant_delta"].includes(classification.kind) && !hookOwned) {
        queueCodexAppServerStream(notificationContext, classification);
      }
      if (classification.kind === "final_assistant_result") {
        const event = codexAppServerNotificationEvent(notification);
        const payload = codexAppServerNotificationEventPayload(notification, event);
        notificationQueue.run(notificationContext, () => {
          return output.recordFinalAssistantResult({
            itemId: classification.itemId,
            notification,
            sessionId: normalizedSessionId,
            source: classification.source,
            text: classification.text,
            threadId: normalizedThreadId,
            turnId: classification.turnId
          });
        });
        debugLog("appServerFinalAssistantResult.received", {
          eventId: normalizeText(event?.id),
          eventType: codexAppServerNotificationEventType(notification, event),
          itemId: normalizeText(codexAppServerNotificationItem(notification)?.id),
          method,
          payloadId: normalizeText(payload?.id),
          stableItemId: classification.itemId,
          source: classification.source,
          sessionId: normalizedSessionId,
          threadId: normalizedThreadId,
          turnId: classification.turnId
        });
      }
      if (classification.kind === "live_progress") {
        if (hookOwned) {
          return;
        }
        notificationQueue.run(notificationContext, () => {
          return output.writeLiveProgress(normalizedSessionId, normalizedThreadId, notification);
        });
      }
      if (method === "item/completed") {
        const item = codexAppServerNotificationItem(notification);
        if (normalizeText(item?.type) === "userMessage") {
          notificationQueue.run(notificationContext, () => {
            return delivery.mirrorTerminalUserMessage(normalizedSessionId, normalizedThreadId, notification);
          });
          return;
        }
        if (codexAppServerAssistantItemText(item)) {
          notificationQueue.run(notificationContext, () => {
            return output.mirrorTerminalAssistantMessage(normalizedSessionId, normalizedThreadId, notification);
          });
          return;
        }
      }
      if (method === "turn/started") {
        codexAppServerAutomaticHookThreads.delete(normalizedThreadId);
        notificationQueue.run(notificationContext, () => recovery.markProviderTurnActive(normalizedSessionId, {
          source: "turn_started",
          status: codexAppServerNotificationTurnStatus(notification) || "inProgress",
          threadId: normalizedThreadId,
          turnId: codexAppServerNotificationTurnId(notification)
        }));
        return;
      }
      if (method === "turn/completed") {
        codexAppServerAutomaticHookThreads.delete(normalizedThreadId);
        const turnId = codexAppServerNotificationTurnId(notification);
        codexAppServerHostNotes.delete(hostNoteKey(normalizedThreadId, turnId));
        const status = codexAppServerNotificationTurnStatus(notification) || "completed";
        if (codexAppServerTurnStatusIsProviderFailure(status)) {
          runProviderFailure(notificationContext, turnId, status);
          return;
        }
        if (codexAppServerTurnStatusIsSuccessfulComplete(status)) {
          notificationQueue.run(notificationContext, () => {
            return recovery.completeTurn(normalizedSessionId, normalizedThreadId, turnId, {
              provider,
              status
            });
          });
        }
        return;
      }
      if (method === "thread/status/changed") {
        const status = codexAppServerNotificationTurnStatus(notification);
        if (codexAppServerTurnStatusIsActive(status)) {
          notificationQueue.run(notificationContext, async () => {
            const turnId = await journal.resolveTurnId(
              normalizedSessionId,
              normalizedThreadId,
              codexAppServerNotificationTurnId(notification)
            );
            await recovery.markProviderTurnActive(normalizedSessionId, {
              source: "thread_status_changed",
              status,
              threadId: normalizedThreadId,
              turnId
            });
          });
          return;
        }
        codexAppServerAutomaticHookThreads.delete(normalizedThreadId);
        const turnId = codexAppServerNotificationTurnId(notification);
        if (codexAppServerTurnStatusIsProviderFailure(status)) {
          runProviderFailure(notificationContext, turnId, status);
          return;
        }
        if (codexAppServerTurnStatusIsSuccessfulComplete(status)) {
          notificationQueue.run(notificationContext, async () => {
            const resolvedTurnId = await journal.resolveTurnId(
              normalizedSessionId,
              normalizedThreadId,
              turnId
            );
            return recovery.completeTurn(normalizedSessionId, normalizedThreadId, resolvedTurnId, {
              provider,
              status
            });
          });
        }
      }
    };
    let unsubscribeNotifications;
    try {
      unsubscribeNotifications = provider.subscribe(onNotification);
      if (typeof unsubscribeNotifications !== "function") {
        throw new Error("Codex observation requires an unsubscribe function.");
      }
    } catch (error) {
      provider.failObservation(error);
      throw error;
    }
    codexAppServerEventSubscriptions.set(key, {
      connectionGeneration: codexAppServerProviderConnectionGeneration(provider),
      unsubscribe: unsubscribeNotifications
    });
    return {
      ok: true,
      status: existing ? "resubscribed" : "subscribed"
    };
  }

  return Object.freeze({
    eventSubscriptions: codexAppServerEventSubscriptions,
    automaticHookThreads: codexAppServerAutomaticHookThreads,
    eventSubscriptionKey: codexAppServerEventSubscriptionKey,
    eventSubscriptionIsCurrent: codexAppServerEventSubscriptionIsCurrent,
    unsubscribeEventSubscription: unsubscribeCodexAppServerEventSubscription,
    reconcileGoalUpdated: reconcileCodexAppServerGoalUpdated,
    publishBackgroundTasks,
    subscribeEvents: subscribeCodexAppServerEvents
  });
}

/** @typedef {ReturnType<typeof createCodexNotificationObserver>} CodexNotificationObserver */
