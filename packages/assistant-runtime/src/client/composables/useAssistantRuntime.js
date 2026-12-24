import { computed, onScopeDispose, ref, shallowRef, toValue, watch } from "vue";
import { useQueryClient } from "@tanstack/vue-query";
import { getClientAppConfig } from "@jskit-ai/kernel/client";
import { normalizeObject, normalizeRecordId, normalizeText } from "@jskit-ai/kernel/shared/support/normalize";
import { createAssistantMessageDelivery } from "@jskit-ai/assistant-core/client/conversation-delivery";
import {
  ASSISTANT_STREAM_EVENT_TYPES,
  MAX_INPUT_CHARS,
  assistantConversationMessagesQueryKey,
  assistantConversationsListQueryKey,
  assistantScopeQueryKey,
  normalizeAssistantStreamEventType,
  normalizeConversationStatus as normalizeAssistantConversationStatus,
  toPositiveInteger
} from "@jskit-ai/assistant-core/shared";
import { conversationWithdrawnDraft } from "@jskit-ai/assistant-core/shared/conversation";
import {
  assistantHttpClient,
  createAssistantApi
} from "@jskit-ai/assistant-core/client";
import { useShellWebErrorRuntime } from "@jskit-ai/shell-web/client/error";
import { usePagedCollection } from "@jskit-ai/http-web/client/composables/usePagedCollection";
import { useSurfaceRouteContext } from "@jskit-ai/shell-web/client/navigation/useSurfaceRouteContext";
import { resolveAssistantRuntimeRoute, resolveAssistantSurfaceConfig } from "../../shared/assistantSurfaces.js";
import {
  buildId,
  interruptPendingToolEvents,
  mapTranscriptEntriesToAssistantState,
  normalizeToolName
} from "../support/assistantRuntimeState.js";
import {
  loadConversationTranscript,
  readNewestTranscriptChanges,
  resolveConversationRestorePolicy
} from "../support/conversationRestoreSupport.js";
import { useWorkspaceWebScopeSupport } from "../support/workspaceScopeSupport.js";
import { useConversationChanges } from "../support/conversationChanges.js";
import { useJskitText } from "../i18n.js";
import { failureMessage } from "../support/conversationFailures.js";
import { UNCONFIRMED_TURN_CODE, askServerToStop, endedWithoutOutcome, pauseBeforeReading } from "../support/turnRecovery.js";
import { resolveTurnTimeoutMs } from "../../shared/assistantRuntimeConfig.js";

const DEFAULT_HISTORY_PAGE_SIZE = 20;
const DEFAULT_HISTORY_STALE_TIME_MS = 60_000;

/** @typedef {{ targetSurfaceId: string, userId: string | null, workspaceSlug: string }} RuntimeScope */

function toNonNegativeInteger(value, fallback) {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0) {
    return fallback;
  }

  return parsed;
}

/**
 * The session storage key of a runtime scope's active conversation.
 * @param {RuntimeScope} scope
 */
function buildScopeStorageKey(scope) {
  const runtimeSurfaceId = normalizeText(scope.targetSurfaceId).toLowerCase() || "assistant";
  const workspaceSlug = normalizeText(scope.workspaceSlug).toLowerCase() || "global";
  const userId = normalizeRecordId(scope.userId, { fallback: "anonymous" });
  return `assistant.activeConversationId:${runtimeSurfaceId}:${workspaceSlug}:${userId}`;
}

/** The browser's session storage, or none outside a browser or where the browser has none. */
function browserSessionStorage() {
  return typeof window === "undefined" ? null : window.sessionStorage || null;
}

/**
 * The conversation this scope had open in this browser tab, or "".
 * @param {RuntimeScope} scope
 */
function readStoredActiveConversationId(scope) {
  const storage = browserSessionStorage();
  if (!storage) {
    return "";
  }

  try {
    return normalizeRecordId(storage.getItem(buildScopeStorageKey(scope)), { fallback: "" });
  } catch {
    return "";
  }
}

/**
 * Remembers this scope's open conversation in this browser tab; an empty id forgets it.
 * @param {RuntimeScope} scope
 * @param {unknown} conversationId
 */
function writeStoredActiveConversationId(scope, conversationId) {
  const storage = browserSessionStorage();
  if (!storage) {
    return;
  }

  const normalizedConversationId = normalizeRecordId(conversationId, { fallback: null });
  const storageKey = buildScopeStorageKey(scope);
  try {
    if (normalizedConversationId) {
      storage.setItem(storageKey, normalizedConversationId);
      return;
    }

    storage.removeItem(storageKey);
  } catch {
    return;
  }
}

function normalizeConversationStatus(value) {
  return normalizeAssistantConversationStatus(value, {
    fallback: "unknown"
  });
}

function formatConversationStartedAt(value) {
  const { formatDateTime, t } = useJskitText();
  const source = normalizeText(value);
  return (source && formatDateTime(source)) || t("jskit.assistant.runtime.conversation.startedAtUnknown");
}

function resolveRuntimePolicy() {
  const appConfig = getClientAppConfig();
  const assistantConfig = normalizeObject(appConfig?.assistant);
  const conversationRestorePolicy = resolveConversationRestorePolicy({
    pageSize: assistantConfig.restoreMessagesPageSize,
    maxEntries: assistantConfig.restoreMessagesMaxEntries
  });

  return Object.freeze({
    timeoutMs: resolveTurnTimeoutMs(appConfig),
    historyPageSize: toPositiveInteger(assistantConfig.historyPageSize, DEFAULT_HISTORY_PAGE_SIZE),
    restoreMessagesPageSize: conversationRestorePolicy.pageSize,
    restoreMessagesMaxEntries: conversationRestorePolicy.maxEntries,
    historyStaleTimeMs: toNonNegativeInteger(assistantConfig.historyStaleTimeMs, DEFAULT_HISTORY_STALE_TIME_MS)
  });
}

/** A send whose acceptance needs no further cleanup. */
function ignoreAcceptance() {}

/**
 * The runtime of the ready-made assistant surface: one streamed conversation at a time, its saved history and the
 * stored active conversation.
 * @param {{
 *   api?: import("@jskit-ai/assistant-core/client/types").AssistantApi,
 *   surfaceId?: import("vue").MaybeRefOrGetter<string>,
 *   integrationId?: import("vue").MaybeRefOrGetter<string>,
 *   pageContext?: import("vue").MaybeRefOrGetter<import("../types.js").AssistantPageContext | null>
 * }} options `api` replaces the surface's standard assistant API. `pageContext` is the page the person has open,
 * read as each message is sent and sent with it: a hint for the model, never permission.
 */
function useAssistantRuntime({ api, surfaceId = "", integrationId = "", pageContext = null }) {
  const runtimePolicy = resolveRuntimePolicy();
  const queryClient = useQueryClient();
  const errorRuntime = useShellWebErrorRuntime();
  const routeContext = useSurfaceRouteContext();
  const workspaceScopeSupport = useWorkspaceWebScopeSupport();
  const { placementContext, currentSurfaceId } = routeContext;
  const appConfig = getClientAppConfig();
  const { t } = useJskitText();

  const messages = ref([]);
  const input = ref("");
  const isStreaming = ref(false);
  const isRestoringConversation = ref(false);
  const error = ref("");
  const pendingToolEvents = ref([]);
  const conversationId = ref(null);
  // The open conversation's record as its read answered it, and whether that read left older messages out.
  const restoredConversation = shallowRef(null);
  const olderMessagesHidden = ref(false);
  const abortController = shallowRef(null);
  const isCanceling = ref(false);
  const delivery = createAssistantMessageDelivery();
  let restoreVersion = 0;
  // The entries the open conversation was last read with, which a change read updates from its newest page.
  let restoredEntries = null;
  // Whether the server answered the running stream's Stop, while Stop waits for it, and when the turn's time limit
  // ends it, in Date.now() time.
  let serverStop = null;
  let turnEndsAt = 0;
  // The stream whose turn the server has named, with its conversation: Stop asks the server only for such a turn.
  let acceptedStream = null;

  const placementSnapshot = computed(() => normalizeObject(placementContext.value));
  const assistantSurface = computed(() =>
    resolveAssistantSurfaceConfig(appConfig, toValue(surfaceId))
  );
  const routeScope = computed(() => workspaceScopeSupport.readRouteScope(routeContext));
  const runtimeRoute = computed(() => resolveAssistantRuntimeRoute(assistantSurface.value,
    normalizeText(routeScope.value.workspaceSlug).toLowerCase()));
  const runtimeScope = computed(() => ({
    targetSurfaceId: normalizeText(assistantSurface.value?.targetSurfaceId).toLowerCase(),
    userId: normalizeRecordId(placementSnapshot.value?.user?.id, { fallback: null }),
    workspaceSlug: runtimeRoute.value.workspaceSlug
  }));
  const hasRuntimeScope = computed(() => runtimeRoute.value.configured && Boolean(runtimeScope.value.userId));

  const runtimeApi = api ?? createAssistantApi({
    request: assistantHttpClient.request,
    requestStream: assistantHttpClient.requestStream,
    resolveBasePath: () => runtimeRoute.value.endpoint,
    resolveSurfaceId: () => normalizeText(currentSurfaceId.value).toLowerCase()
  });

  const activeConversationId = computed(() => normalizeRecordId(conversationId.value, { fallback: "" }));
  // The server takes at most MAX_INPUT_CHARS characters: a longer draft is refused whole, never cut.
  const inputTooLong = computed(() => normalizeText(input.value).length > MAX_INPUT_CHARS);
  const canSend = computed(() => {
    return Boolean(
      hasRuntimeScope.value &&
        !isStreaming.value &&
        !isRestoringConversation.value &&
        normalizeText(input.value) &&
        !inputTooLong.value
    );
  });
  const canStartNewConversation = computed(() => Boolean(hasRuntimeScope.value && !isStreaming.value && !isRestoringConversation.value));
  const scopeKey = computed(() => JSON.stringify(runtimeScope.value));

  function setRuntimeError(message, dedupeKey = "") {
    const normalizedMessage = normalizeText(message);
    error.value = normalizedMessage;
    if (!normalizedMessage) {
      return;
    }

    errorRuntime.report({
      source: "assistant.runtime",
      message: normalizedMessage,
      severity: "error",
      channel: "banner",
      dedupeKey: dedupeKey || `assistant.runtime:error:${normalizedMessage}`,
      dedupeWindowMs: 3000
    });
  }

  const conversationHistoryCollection = usePagedCollection({
    queryKey: computed(() =>
      [...assistantConversationsListQueryKey(runtimeScope.value, {
        limit: runtimePolicy.historyPageSize
      }), runtimeScope.value.userId]
    ),
    queryFn: ({ pageParam = null }) =>
      runtimeApi.listConversations({
        cursor: pageParam,
        limit: runtimePolicy.historyPageSize
      }),
    initialPageParam: null,
    dedupeBy(entry) {
      return normalizeRecordId(entry?.id, { fallback: normalizeText(entry?.id) });
    },
    enabled: computed(() => hasRuntimeScope.value),
    queryOptions: {
      staleTime: runtimePolicy.historyStaleTimeMs,
      refetchOnMount: false,
      refetchOnWindowFocus: false
    },
    fallbackLoadError: t("jskit.assistant.runtime.history.listFailed")
  });

  const conversationHistory = conversationHistoryCollection.items;
  const conversationHistoryLoading = computed(
    () => Boolean(conversationHistoryCollection.isLoading.value && !conversationHistoryCollection.isLoadingMore.value)
  );
  const conversationHistoryLoadingMore = conversationHistoryCollection.isLoadingMore;
  const conversationHistoryHasMore = conversationHistoryCollection.hasMore;
  const conversationHistoryError = conversationHistoryCollection.loadError;

  // The conversation this tab had open is read again by its id, wherever it is in the history: the server answers
  // whether it still exists, and one it no longer shows this person is forgotten.
  watch(
    [hasRuntimeScope, runtimeScope, conversationId, isRestoringConversation],
    async ([nextHasRuntimeScope, nextRuntimeScope, nextConversationId, nextIsRestoringConversation]) => {
      if (!nextHasRuntimeScope || nextIsRestoringConversation || isStreaming.value) return;
      if (normalizeRecordId(nextConversationId, { fallback: null })) return;
      const storedConversationId = readStoredActiveConversationId(nextRuntimeScope);
      if (storedConversationId) await selectConversationById(storedConversationId, { preserveDraft: true, stored: true });
    },
    {
      immediate: true
    }
  );

  function appendMessage(payload) {
    messages.value = [...messages.value, payload];
  }

  function updateMessage(messageId, updater) {
    messages.value = messages.value.map((message) => {
      if (message.id !== messageId) {
        return message;
      }

      const patch = typeof updater === "function" ? updater(message) : updater;
      return {
        ...message,
        ...(patch && typeof patch === "object" ? patch : {})
      };
    });
  }

  function findMessage(messageId) {
    return messages.value.find((entry) => entry.id === messageId) || null;
  }

  // Invalidation refetches the active conversation list; a turn never changes the scope's settings.
  async function invalidateConversations() {
    if (!hasRuntimeScope.value) {
      return;
    }

    await queryClient.invalidateQueries({
      queryKey: [...assistantScopeQueryKey(runtimeScope.value), "conversations"]
    });
  }

  async function refreshConversationHistory() {
    if (!hasRuntimeScope.value) {
      return;
    }

    await conversationHistoryCollection.reload();
  }

  async function loadMoreConversationHistory() {
    await conversationHistoryCollection.loadMore();
  }

  async function selectConversationById(nextConversationId, { preserveDraft = false, changes = false, stored = false } = {}) {
    const normalizedConversationId = normalizeRecordId(nextConversationId, { fallback: "" });
    if (!normalizedConversationId || isStreaming.value || isRestoringConversation.value || !hasRuntimeScope.value) {
      return;
    }

    const version = ++restoreVersion;
    const scope = runtimeScope.value;
    const previousDraft = input.value;
    if (!preserveDraft) input.value = "";
    // Another person's change is read quietly: the conversation stays on screen while it is read.
    if (!changes) isRestoringConversation.value = true;
    setRuntimeError("");

    try {
      const policy = { pageSize: runtimePolicy.restoreMessagesPageSize, maxEntries: runtimePolicy.restoreMessagesMaxEntries };
      let record = null;
      const fetchPage = async (page, pageSize) => {
        const read = await queryClient.fetchQuery({
          queryKey: [...assistantConversationMessagesQueryKey(scope, normalizedConversationId, { page, pageSize }), scope.userId],
          queryFn: () => {
            if (version !== restoreVersion) throw new DOMException("Conversation changed.", "AbortError");
            return runtimeApi.getConversationMessages(normalizedConversationId, { page, pageSize });
          },
          staleTime: runtimePolicy.historyStaleTimeMs
        });
        record = read?.conversation || record;
        return read;
      };
      const newest = changes && restoredEntries?.id === normalizedConversationId &&
        await readNewestTranscriptChanges({ ...policy, entries: restoredEntries.entries, fetchPage });
      const transcript = newest ? null : await loadConversationTranscript({ ...policy, fetchPage });
      const entries = newest || transcript.entries;
      if (version !== restoreVersion) return;
      restoredEntries = { id: normalizedConversationId, entries };
      if (transcript) olderMessagesHidden.value = transcript.truncated;
      if (record || !changes) restoredConversation.value = record;
      const restored = mapTranscriptEntriesToAssistantState(entries);
      conversationId.value = normalizedConversationId;
      writeStoredActiveConversationId(scope, normalizedConversationId);
      delivery.reset();
      messages.value = restored.messages;
      pendingToolEvents.value = restored.pendingToolEvents;
    } catch (loadError) {
      // A quiet change read that fails leaves the conversation as shown; the next change reads it again.
      if (version !== restoreVersion || changes) return;
      if (readStoredActiveConversationId(scope) === normalizedConversationId) writeStoredActiveConversationId(scope, "");
      if (!input.value) input.value = previousDraft;
      // The tab's stored conversation deleted since, or no longer shown to this person, is forgotten without a word.
      if (stored && [403, 404].includes(Number(loadError?.status))) return;
      setRuntimeError(normalizeText(failureMessage(loadError)) || t("jskit.assistant.runtime.history.conversationLoadFailed"));
    } finally {
      if (version === restoreVersion) isRestoringConversation.value = false;
    }
  }

  async function selectConversation(conversation) {
    await selectConversationById(conversation?.id);
  }

  function clearView() {
    restoreVersion += 1;
    restoredEntries = null;
    restoredConversation.value = null;
    olderMessagesHidden.value = false;
    delivery.reset();
    abortController.value?.abort();
    abortController.value = null;
    messages.value = [];
    pendingToolEvents.value = [];
    input.value = "";
    error.value = "";
    conversationId.value = null;
    isStreaming.value = false;
    isCanceling.value = false;
    isRestoringConversation.value = false;
  }

  function startNewConversation() {
    if (!canStartNewConversation.value) return;
    writeStoredActiveConversationId(runtimeScope.value, "");
    clearView();
  }

  // A shared conversation another person changed is read again here, keeping the draft, once this browser is idle.
  useConversationChanges({ enabled: hasRuntimeScope, surfaceId: () => runtimeScope.value.targetSurfaceId, readerId: () => runtimeScope.value.userId,
    activeConversationId: () => activeConversationId.value, busy: () => isStreaming.value || isRestoringConversation.value,
    refreshList: invalidateConversations, readConversation: changedId => selectConversationById(changedId, { preserveDraft: true, changes: true }) });

  watch(scopeKey, clearView, { flush: "sync" });
  onScopeDispose(clearView);

  // Asks the server to stop the conversation's turn, which nothing else stops there but its time limit (a stream
  // that closes leaves it running), and ends the stream here. Stop asks until the server answers, within the turn's
  // time limit, and the turn counts as running (Stopping…, Send off) until then, so the next message never meets it;
  // the time limit's own end asks once, as the server stops the turn then itself.
  function stopTurn(controller, { untilAnswered = true } = {}) {
    const stoppedConversationId = normalizeRecordId(conversationId.value, { fallback: null });
    if (stoppedConversationId) {
      serverStop = askServerToStop(() => runtimeApi.cancelConversation(stoppedConversationId), untilAnswered ? turnEndsAt : 0);
    }
    controller.abort();
  }

  function cancelStream() {
    if (!abortController.value || isCanceling.value) return;
    isCanceling.value = true;
    // Until the server names the turn's conversation the turn may not have started there, and a stop request could
    // miss it: Stop then waits for that first event.
    if (acceptedStream === abortController.value) stopTurn(abortController.value);
  }

  async function sendMessage({ attachments = [], onAccepted = ignoreAcceptance, retryMessageId = "" } = {}) {
    if (isStreaming.value || isRestoringConversation.value || !hasRuntimeScope.value) return false;
    const retry = retryMessageId ? delivery.find(retryMessageId) : null;
    if (retryMessageId && retry?.status !== "failed") return false;
    if (!retry && inputTooLong.value) return false;
    const message = normalizeText(input.value) || (attachments.length ? t("jskit.assistant.runtime.request.reviewAttachedFiles") : "");
    const parsedConversationId = normalizeRecordId(conversationId.value, { fallback: null });
    // The page open as this message is sent; a resend keeps the one its message was first sent with.
    const page = retry ? null : toValue(pageContext);
    const payload = retry?.payload || {
      message,
      displayAttachments: attachments,
      request: {
        input: message,
        ...(parsedConversationId ? { conversationId: parsedConversationId } : {}),
        ...(attachments.length ? { attachmentIds: attachments.map(file => file.attachmentId) } : {}),
        ...(toValue(integrationId) ? { integrationId: toValue(integrationId) } : {}),
        ...(page ? { pageContext: page } : {})
      }
    };
    if (!payload.message) return false;
    if (!retry) input.value = "";
    try {
      return await delivery.send(payload, {
        messageId: retryMessageId || buildId("message"),
        deliver(submission) {
          const admission = Promise.withResolvers();
          runStream(submission, { onAccepted, admission }).then(
            () => admission.reject(new Error(t("jskit.assistant.runtime.request.notConfirmed"))),
            admission.reject
          );
          return admission.promise;
        }
      });
    } catch {
      // The shared delivery state owns failures before the server accepts a turn.
      return false;
    }
  }

  async function runStream({ messageId, message: normalizedInput, displayAttachments: attachments, request }, { onAccepted, admission }) {
    const assistantMessageId = buildId("assistant");
    let accepted = false;
    let admissionError = "";
    setRuntimeError("");
    isStreaming.value = true;
    serverStop = null;

    const streamAbortController = new AbortController();
    abortController.value = streamAbortController;

    // The turn's time limit ends it here, and asks the server, which stops it then too, once the server has named it.
    turnEndsAt = Date.now() + runtimePolicy.timeoutMs;
    const streamTimeout = setTimeout(() => {
      if (streamAbortController.signal.aborted) return;
      if (accepted) stopTurn(streamAbortController, { untilAnswered: false });
      else streamAbortController.abort();
    }, runtimePolicy.timeoutMs);

    let streamDoneStatus = "";
    // Whether the server reported the turn's failure, and whether a stream of the turn ended without its outcome.
    let turnFailed = false;
    let recovering = false;
    const ownsStream = () => abortController.value === streamAbortController;

    function onEvent(event) {
      if (!ownsStream() || streamAbortController.signal.aborted) return;
      const eventType = normalizeAssistantStreamEventType(event?.type, "");

      if (eventType === ASSISTANT_STREAM_EVENT_TYPES.META && Object.hasOwn(event || {}, "conversationId")) {
        if (!accepted) {
          accepted = true;
          // A message's storedId, its saved row's id, arrives with the turn's end.
          appendMessage({ id: messageId, storedId: null, role: "user", kind: "chat", text: normalizedInput, attachments, status: "done" });
          appendMessage({ id: assistantMessageId, storedId: null, role: "assistant", kind: "chat", text: "", status: "streaming" });
          delivery.reconcile([{ user: { messageId } }]);
          onAccepted();
          admission.resolve(true);
        }
        conversationId.value = normalizeRecordId(event?.conversationId, { fallback: null });
        writeStoredActiveConversationId(runtimeScope.value, conversationId.value);
        acceptedStream = streamAbortController;
        // A Stop pressed before the server named the turn asks the server now.
        if (isCanceling.value) stopTurn(streamAbortController);
        return;
      }

      if (eventType === ASSISTANT_STREAM_EVENT_TYPES.ASSISTANT_DELTA) {
        const delta = String(event?.delta || "");
        if (!delta) {
          return;
        }

        updateMessage(assistantMessageId, (message) => ({
          text: `${String(message?.text || "")}${delta}`,
          status: "streaming"
        }));
        return;
      }

      if (eventType === ASSISTANT_STREAM_EVENT_TYPES.ASSISTANT_MESSAGE) {
        const text = String(event?.text || "");
        const withdrawn = conversationWithdrawnDraft(event?.withdrawn);
        updateMessage(assistantMessageId, {
          text,
          status: event.status === "streaming" ? "streaming" : "done",
          ...(withdrawn ? { withdrawn } : {})
        });
        return;
      }

      if (eventType === ASSISTANT_STREAM_EVENT_TYPES.TOOL_CALL) {
        const toolCallId = normalizeText(event?.toolCallId) || buildId("tool_call");
        // A replay of the turn names again the tools this stream already showed.
        if (pendingToolEvents.value.some(toolEvent => toolEvent.id === toolCallId)) return;
        pendingToolEvents.value = [
          ...pendingToolEvents.value,
          {
            id: toolCallId,
            messageId: assistantMessageId,
            name: normalizeToolName(event?.name),
            arguments: String(event?.arguments || ""),
            status: "pending",
            result: null,
            error: null
          }
        ];
        return;
      }

      if (eventType === ASSISTANT_STREAM_EVENT_TYPES.TOOL_RESULT) {
        const toolCallId = normalizeText(event?.toolCallId);
        if (toolCallId) {
          pendingToolEvents.value = pendingToolEvents.value.map((toolEvent) => {
            if (toolEvent.id !== toolCallId) {
              return toolEvent;
            }

            const failed = event?.ok === false;
            return {
              ...toolEvent,
              status: failed ? "failed" : "done",
              result: failed ? null : event?.result,
              error: failed ? event?.error || null : null
            };
          });
        }
        return;
      }

      if (eventType === ASSISTANT_STREAM_EVENT_TYPES.ERROR) {
        // A turn still running when its request is sent again: the reads below ask again.
        if (event?.code === UNCONFIRMED_TURN_CODE) return;
        if (!accepted) {
          admissionError = normalizeText(failureMessage(event)) || t("jskit.assistant.runtime.request.failed");
          return;
        }
        turnFailed = true;
        setRuntimeError(
          normalizeText(failureMessage(event)) || t("jskit.assistant.runtime.request.failed"),
          "assistant.runtime:stream-event-error"
        );
        updateMessage(assistantMessageId, {
          status: "error"
        });
        return;
      }

      if (eventType === ASSISTANT_STREAM_EVENT_TYPES.DONE) {
        streamDoneStatus = normalizeText(event?.status).toLowerCase();
        // A completed turn names its two saved messages.
        const storedMessageIds = normalizeObject(event?.storedMessageIds);
        if (storedMessageIds.user) updateMessage(messageId, { storedId: String(storedMessageIds.user) });
        if (storedMessageIds.assistant) updateMessage(assistantMessageId, { storedId: String(storedMessageIds.assistant) });
      }
    }

    try {
      // A stream that ends without the turn's outcome (a proxy or the network dropped it, or the server says the turn
      // still runs) sends the same request again: the server never runs a message id twice, so it answers with the
      // turn's saved outcome, or that it still runs, and the next read follows after a pause.
      for (let attempt = 0; ; attempt += 1) {
        streamDoneStatus = "";
        const streamError = await runtimeApi.streamChat({ ...request, messageId }, { signal: streamAbortController.signal, onEvent })
          .then(() => null, (thrown) => thrown);
        if (!ownsStream()) return;
        if (!accepted) throw streamError || new Error(admissionError || t("jskit.assistant.runtime.request.notConfirmed"));
        if (streamAbortController.signal.aborted) break;
        if (!endedWithoutOutcome({ doneStatus: streamDoneStatus, failed: turnFailed, error: streamError })) {
          if (streamError) throw streamError;
          break;
        }
        recovering = true;
        await pauseBeforeReading(attempt, streamAbortController.signal);
      }

      if (streamAbortController.signal.aborted) streamDoneStatus = "aborted";
      // A stopped turn ends here once the server has answered its stop.
      const stopAnswered = serverStop ? await serverStop : true;
      if (!ownsStream()) return;
      const assistantMessage = findMessage(assistantMessageId);
      const assistantMessageText = normalizeText(assistantMessage?.text);
      if (recovering && streamAbortController.signal.aborted && !isCanceling.value) {
        // The turn's time ran out while it was read again, and the server never gave its outcome.
        setRuntimeError(t("jskit.assistant.runtime.request.streamLost"), "assistant.runtime:stream-lost");
        updateMessage(assistantMessageId, { status: "error" });
      } else if (!stopAnswered && isCanceling.value) {
        setRuntimeError(t("jskit.assistant.runtime.request.stopFailed"), "assistant.runtime:stop-failed");
        updateMessage(assistantMessageId, { status: "error" });
      } else if (!assistantMessageText && streamDoneStatus !== "aborted") {
        if (!error.value) {
          setRuntimeError(t("jskit.assistant.runtime.request.noOutput"), "assistant.runtime:empty-output");
        }
        updateMessage(assistantMessageId, { status: "error" });
      } else if (streamDoneStatus === "aborted") {
        updateMessage(assistantMessageId, { status: "canceled" });
      } else {
        updateMessage(assistantMessageId, (message) => ({
          status: message.status === "streaming" ? "done" : message.status
        }));
      }
    } catch (streamError) {
      if (!ownsStream()) return;
      if (!accepted) throw streamError;
      setRuntimeError(normalizeText(failureMessage(streamError)) || t("jskit.assistant.runtime.request.failed"));
      updateMessage(assistantMessageId, { status: "error" });
    } finally {
      clearTimeout(streamTimeout);
      if (ownsStream() && serverStop) await serverStop;
      if (ownsStream()) {
        const answer = findMessage(assistantMessageId);
        if (answer?.status === "error") {
          updateMessage(assistantMessageId, { error: error.value });
          if (!answer.text && !input.value) input.value = normalizedInput;
        }
        pendingToolEvents.value = interruptPendingToolEvents(pendingToolEvents.value);
        abortController.value = null;
        isStreaming.value = false;
        isCanceling.value = false;
        if (accepted) await invalidateConversations();
      }
    }
  }

  // The open conversation: its entry in the loaded history, or else the record its read answered, which names a
  // conversation older than the loaded pages.
  const activeConversation = computed(() => {
    const id = activeConversationId.value;
    if (!id) return null;
    return conversationHistory.value.find(entry => normalizeRecordId(entry?.id, { fallback: "" }) === id) ||
      (normalizeRecordId(restoredConversation.value?.id, { fallback: "" }) === id ? restoredConversation.value : null);
  });

  const viewer = computed(() => {
    const user = normalizeObject(placementSnapshot.value.user);

    return {
      id: runtimeScope.value.userId,
      displayName: normalizeText(user.displayName || user.name) || t("jskit.assistant.runtime.viewer.you"),
      avatarUrl: normalizeText(user.avatarUrl)
    };
  });

  return {
    meta: {
      normalizeConversationStatus,
      formatConversationStartedAt,
      maxInputCharacters: MAX_INPUT_CHARS
    },
    delivery,
    state: {
      messages,
      input,
      isStreaming,
      isCanceling,
      hasRuntimeScope,
      scopeKey,
      isRestoringConversation,
      error,
      pendingToolEvents,
      conversationId,
      activeConversationId,
      activeConversation,
      olderMessagesHidden,
      inputTooLong,
      conversationHistory,
      conversationHistoryLoading,
      conversationHistoryLoadingMore,
      conversationHistoryHasMore,
      conversationHistoryError,
      canSend,
      canStartNewConversation
    },
    actions: {
      sendMessage,
      cancelStream,
      startNewConversation,
      clearConversation: startNewConversation,
      selectConversation,
      selectConversationById,
      refreshConversationHistory,
      loadMoreConversationHistory
    },
    viewer
  };
}

export { useAssistantRuntime };
