import { computed, ref, toValue } from "vue";
import { getClientAppConfig } from "@jskit-ai/kernel/client";
import { normalizeText } from "@jskit-ai/kernel/shared/support/normalize";
import { assistantHttpClient } from "@jskit-ai/assistant-core/client";
import { useRealtimeEvent } from "@jskit-ai/realtime/client/composables/useRealtimeEvent";
import { useSurfaceRouteContext } from "@jskit-ai/shell-web/client/navigation/useSurfaceRouteContext";
import { ASSISTANT_MEMORY_CHANGED, ASSISTANT_MEMORY_MAX_CHARACTERS } from "../../shared/assistantMemory.js";
import { resolveAssistantRuntimeRoute, resolveAssistantSurfaceConfig } from "../../shared/assistantSurfaces.js";
import { useWorkspaceWebScopeSupport } from "../support/workspaceScopeSupport.js";
import { useJskitText } from "../i18n.js";

/** A workspace whose memory was never saved, as the server answers it. */
const EMPTY_MEMORY = Object.freeze({ revision: 0, text: "", updatedAt: null, updatedByUserId: null, updatedByName: null });

/**
 * The workspace's assistant memory as its dialog edits it: the note read, the person's draft, and its save against the
 * revision read. When someone else saved first, the save is refused and the draft is kept: `conflict` holds their
 * note, Save then replaces it, and `discard()` shows it instead. A refused save whose draft is already the saved note
 * (a save sent again after it was written) counts as saved. While `open`, a notice that someone saved a newer revision
 * (`assistant.memory.changed`) reads the note again: an untouched draft shows it, an edited one is kept as after a
 * refused save. The memory belongs to a workspace: on a surface without one nothing is sent, and `error` says so.
 * @param {{
 *   surfaceId: import("vue").MaybeRefOrGetter<string>,
 *   open?: import("vue").MaybeRefOrGetter<boolean>,
 *   request?: (url: string, options: object) => Promise<any>
 * }} options `open` is whether the dialog is open; `request` is the assistant's HTTP client's.
 */
function useAssistantMemory({ surfaceId, open = false, request = assistantHttpClient.request }) {
  const appConfig = getClientAppConfig();
  const routeContext = useSurfaceRouteContext();
  const workspaceScopeSupport = useWorkspaceWebScopeSupport();
  const { serverMessage, t } = useJskitText();

  const memory = ref(EMPTY_MEMORY);
  const draft = ref("");
  const conflict = ref(null);
  const loading = ref(false);
  const saving = ref(false);
  const error = ref("");

  const endpoint = computed(() => {
    const surface = resolveAssistantSurfaceConfig(appConfig, toValue(surfaceId));
    const route = resolveAssistantRuntimeRoute(surface,
      normalizeText(workspaceScopeSupport.readRouteScope(routeContext).workspaceSlug).toLowerCase());
    return route.configured && route.workspaceSlug ? `${route.endpoint}/memory` : "";
  });
  const available = computed(() => Boolean(endpoint.value));
  const changed = computed(() => draft.value.trim() !== memory.value.text);
  const tooLong = computed(() => draft.value.trim().length > ASSISTANT_MEMORY_MAX_CHARACTERS);

  function send(method, body) {
    return request(endpoint.value, {
      method,
      headers: { "x-jskit-surface": normalizeText(toValue(routeContext.currentSurfaceId)).toLowerCase() },
      ...(body ? { body } : {})
    });
  }

  /** Whether the memory can be read here; when not, `error` says it needs a workspace. */
  function requireAvailable() {
    if (available.value) return true;
    error.value = t("jskit.assistant.runtime.memory.needsWorkspace");
    return false;
  }

  /** Reads the note, and shows it in the draft. */
  async function load() {
    if (!requireAvailable()) return;
    loading.value = true;
    error.value = "";
    try {
      memory.value = await send("GET");
      draft.value = memory.value.text;
      conflict.value = null;
    } catch (failure) {
      error.value = serverMessage(failure, t("jskit.assistant.runtime.memory.loadFailed"));
    } finally {
      loading.value = false;
    }
  }

  /** The save itself: true once the draft is the saved note, false when someone else saved first. */
  async function saveDraft() {
    try {
      memory.value = await send("PUT", { expectedRevision: memory.value.revision, text: draft.value });
      draft.value = memory.value.text;
      conflict.value = null;
      return true;
    } catch (failure) {
      if (failure.code === "assistant.memory.stale") return keepDraftOver(await send("GET"));
      throw failure;
    }
  }

  /** Saves the draft against the revision read; true once it is the saved note, false when it is not. */
  async function save() {
    if (!requireAvailable()) return false;
    saving.value = true;
    error.value = "";
    try {
      return await saveDraft();
    } catch (failure) {
      error.value = serverMessage(failure, t("jskit.assistant.runtime.memory.saveFailed"));
      return false;
    } finally {
      saving.value = false;
    }
  }

  /** After a refused save: the note someone else saved becomes the one Save replaces, and the draft stays. */
  function keepDraftOver(current) {
    memory.value = current;
    if (current.text === draft.value.trim()) {
      draft.value = current.text;
      conflict.value = null;
      return true;
    }
    conflict.value = current;
    return false;
  }

  /** Someone saved the note's revision `payload.revision`: a newer one than shown is read again, unless a read or save is under way. */
  async function noticeChange(payload) {
    const revision = Number(payload?.revision);
    if (!Number.isInteger(revision) || revision <= memory.value.revision || loading.value || saving.value) return;
    let current;
    try {
      current = await send("GET");
    } catch {
      return;
    }
    if (loading.value || saving.value || current.revision <= memory.value.revision) return;
    if (changed.value || conflict.value) {
      keepDraftOver(current);
      return;
    }
    memory.value = current;
    draft.value = current.text;
  }

  useRealtimeEvent({
    event: ASSISTANT_MEMORY_CHANGED,
    enabled: computed(() => available.value && Boolean(toValue(open))),
    onEvent: ({ payload }) => noticeChange(payload)
  });

  /** Drops the draft for the saved note. */
  function discard() {
    draft.value = memory.value.text;
    conflict.value = null;
  }

  return {
    available,
    memory,
    draft,
    conflict,
    loading,
    saving,
    error,
    changed,
    tooLong,
    maxCharacters: ASSISTANT_MEMORY_MAX_CHARACTERS,
    load,
    save,
    discard
  };
}

export { useAssistantMemory };
