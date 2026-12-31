import { computed, proxyRefs } from "vue";
import { useRoute } from "vue-router";
import { ROUTE_VISIBILITY_WORKSPACE } from "@jskit-ai/kernel/shared/support/visibility";
import { useAddEditCore } from "../runtime/useAddEditCore.js";
import { useEndpointResource } from "../runtime/useEndpointResource.js";
import { useOperationScope } from "../internal/useOperationScope.js";
import { createAddEditUiRuntime } from "../runtime/addEditUiRuntime.js";
import { useUiFeedback } from "../runtime/useUiFeedback.js";
import { useFieldErrorBag } from "../runtime/useFieldErrorBag.js";
import {
  createLoadRetryActionFactory,
  setupRouteChangeCleanup,
  setupOperationErrorReporting
} from "../runtime/operationUiHelpers.js";
import {
  resolveResourceMessages
} from "../support/scopeHelpers.js";
import { resolveLoadErrorStatus, resolveScreenReadRequestRecovery } from "../support/resourceLoadStateHelpers.js";
import { toLoadRefusalMessage } from "../support/errorMessageHelpers.js";
import { createRequestQueryRuntime } from "../support/requestQueryRuntimeSupport.js";
import { resolveRouteParamNamesInOrder } from "../support/routeTemplateHelpers.js";
import { useJskitText } from "../../i18n.js";

const { t } = useJskitText();

/** @param {import("../../types.js").AddEditOptions} options */
function useAddEdit({
  ownershipFilter = ROUTE_VISIBILITY_WORKSPACE,
  surfaceId = "",
  access = "auto",
  resource = null,
  apiSuffix = "",
  queryKeyFactory,
  viewPermissions = [],
  savePermissions = [],
  readMethod = "GET",
  readEnabled = true,
  writeMethod = "PATCH",
  client,
  transport,
  requestRecovery,
  requestRecoveryLabel,
  placementSource = "http-web.add-edit",
  fallbackLoadError = "jskit.http.resource.loadFailed",
  fallbackSaveError = "",
  fieldErrorKeys,
  shownFieldErrorKeys,
  clearOnRouteChange = true,
  model,
  input,
  mapLoadedToModel,
  buildRawPayload,
  buildSavePayload,
  onSaveSuccess,
  validationFeedback = true,
  requestQueryParams,
  recordIdParam = "recordId",
  routeParams = null,
  routeRecordId,
  apiUrlTemplate = "",
  viewUrlTemplate = "",
  listUrlTemplate = "",
  saveRecordIdSelector,
  messages = {},
  realtime
}) {
  const route = useRoute();
  const addEditUiRuntime = createAddEditUiRuntime({
    recordIdParam,
    routeParams: routeParams ?? computed(() => route?.params || {}),
    routeParamNames: computed(() => resolveRouteParamNamesInOrder(route)),
    routePath: computed(() => route?.path || ""),
    routeRecordId,
    apiUrlTemplate,
    viewUrlTemplate,
    listUrlTemplate,
    saveRecordIdSelector
  });
  const normalizedApiUrlTemplate = String(apiUrlTemplate || "").trim();
  const effectiveApiSuffix = normalizedApiUrlTemplate ? addEditUiRuntime.apiSuffix : apiSuffix;
  const operationScope = useOperationScope({
    ownershipFilter,
    surfaceId,
    access,
    apiSuffix: effectiveApiSuffix,
    model,
    readEnabled,
    queryKeyFactory,
    permissionSets: {
      view: viewPermissions,
      save: savePermissions
    },
    realtime
  });
  const routeContext = operationScope.routeContext;
  const resolvedMessages = {
    ...resolveResourceMessages(resource, {
      // Keys, rendered when shown so they follow a language switch.
      validation: "jskit.http.feedback.fixInvalidValues",
      saveSuccess: "jskit.http.feedback.saved",
      saveError: "jskit.http.feedback.saveFailed"
    }),
    ...(messages && typeof messages === "object" ? messages : {})
  };
  // One save-error string for the endpoint and its feedback: an explicit
  // fallbackSaveError, otherwise the resolved resource/messages saveError.
  const effectiveMessages = {
    ...resolvedMessages,
    saveError: String(fallbackSaveError || "").trim() ||
      String(resolvedMessages.saveError || "").trim() ||
      "jskit.http.feedback.saveFailed"
  };

  const canView = operationScope.permissionGate("view");
  const canSave = operationScope.permissionGate("save");
  const queryCanRun = operationScope.queryCanRun(canView);
  const queryParamsContext = computed(() => {
    return Object.freeze({
      surfaceId: operationScope.routeContext.currentSurfaceId.value,
      scopeParamValue: operationScope.scopeParamValue.value,
      ownershipFilter: operationScope.normalizedOwnershipFilter,
      recordId: addEditUiRuntime.recordId.value,
      model
    });
  });
  const requestQueryRuntime = createRequestQueryRuntime({
    requestQueryParams,
    context: queryParamsContext,
    sourceQueryKey: operationScope.queryKey
  });

  const endpointResource = useEndpointResource({
    queryKey: requestQueryRuntime.queryKey,
    path: operationScope.apiPath,
    enabled: queryCanRun,
    client,
    readMethod,
    writeMethod,
    readQuery: requestQueryRuntime.requestQuery,
    transport,
    requestRecovery: resolveScreenReadRequestRecovery(requestRecovery, { caller: "useAddEdit", requestRecoveryLabel }),
    requestRecoveryLabel: requestRecoveryLabel ?? t("jskit.http.resource.label"),
    fallbackLoadError,
    fallbackSaveError: effectiveMessages.saveError
  });

  const fieldBag = useFieldErrorBag(fieldErrorKeys, { shownKeys: shownFieldErrorKeys });
  const feedback = useUiFeedback({
    source: `${placementSource}.feedback`,
    fieldBag
  });

  const addEdit = useAddEditCore({
    model,
    resource: endpointResource,
    queryKey: requestQueryRuntime.queryKey,
    canSave,
    fieldBag,
    feedback,
    input,
    mapLoadedToModel,
    buildRawPayload,
    buildSavePayload,
    onSaveSuccess,
    validationFeedback,
    messages: effectiveMessages
  });

  setupRouteChangeCleanup({
    enabled: clearOnRouteChange,
    route: routeContext.route,
    feedback,
    onClear: addEdit.resetValidation
  });

  const isInitialLoading = operationScope.isLoading(endpointResource.isInitialLoading);
  const isFetching = operationScope.isLoading(endpointResource.isFetching);
  const isRefetching = computed(() => Boolean(isFetching.value && !isInitialLoading.value));
  // Fields lock while the form saves. A read of the record again leaves them open: it keeps what the person changes
  // meanwhile, as it keeps every unsaved edit, so the person goes on typing through it.
  const isFieldLocked = computed(() => Boolean(!canSave.value || addEdit.saving.value));
  const isSubmitDisabled = computed(() =>
    Boolean(isInitialLoading.value || isRefetching.value || !canSave.value || addEdit.saving.value)
  );
  // The part of isSubmitDisabled that passes by itself: the save, or the record's reload, is running. Save keeps
  // keyboard focus meanwhile (ShellPageAction's `pending`, or v-pending), instead of being disabled.
  const isSubmitPending = computed(() => Boolean(addEdit.saving.value || isRefetching.value));
  const loadError = operationScope.loadError(endpointResource.loadError);
  // The HTTP status of the failed load, or 0: the form's Retry and its notice offer Retry only when it can help.
  const errorStatus = computed(() => resolveLoadErrorStatus(endpointResource.query.error.value));
  // What the form says when the server refused its record read, or "" when trying again may help.
  const loadRefusalMessage = computed(() => toLoadRefusalMessage(endpointResource.query.error.value));
  const isLoading = operationScope.isLoading(endpointResource.isLoading);
  const canRetryLoad = computed(() => readEnabled !== false);

  async function refresh() {
    if (!canRetryLoad.value) {
      return null;
    }

    return endpointResource.reload();
  }

  setupOperationErrorReporting({
    source: `${placementSource}.load`,
    loadError,
    dedupeWindowMs: 0,
    loadActionFactory: createLoadRetryActionFactory({
      errorStatus,
      retry: refresh,
      enabled: canRetryLoad
    })
  });

  return proxyRefs({
    canView,
    canSave,
    loadError,
    errorStatus,
    loadRefusalMessage,
    isInitialLoading,
    isFetching,
    isRefetching,
    isFieldLocked,
    isSubmitDisabled,
    isSubmitPending,
    canRetryLoad,
    isLoading,
    isSaving: addEdit.saving,
    fieldErrors: addEdit.fieldErrors,
    validationAttempted: addEdit.validationAttempted,
    validationErrors: addEdit.validationErrors,
    resetValidation: addEdit.resetValidation,
    message: addEdit.message,
    messageType: addEdit.messageType,
    submit: addEdit.submit,
    conflicts: addEdit.conflicts,
    acceptServerValue: addEdit.acceptServerValue,
    keepOwnValue: addEdit.keepOwnValue,
    hasUnsavedEdits: addEdit.hasUnsavedEdits,
    discardEdits: addEdit.discardEdits,
    applyLoaded: addEdit.applyLoaded,
    refresh,
    resource: endpointResource,
    recordId: addEditUiRuntime.recordId,
    listUrl: addEditUiRuntime.listUrl,
    cancelUrl: addEditUiRuntime.cancelUrl,
    resolveParams: addEditUiRuntime.resolveParams,
    resolveViewUrl: addEditUiRuntime.resolveViewUrl,
    resolveSavedViewUrl: addEditUiRuntime.resolveSavedViewUrl
  });
}

export { useAddEdit };
