import { computed, ref } from "vue";
import { normalizeText } from "@jskit-ai/kernel/shared/support/normalize";
import {
  normalizeCrudLookupApiPath,
  normalizeCrudLookupNamespace,
  normalizeCrudLookupContainerKey,
  resolveCrudLookupApiPathFromNamespace
} from "@jskit-ai/resource-crud-core/shared/crudLookup";
import { normalizeSurfaceId } from "@jskit-ai/kernel/shared/surface/registry";
import { useList } from "../records/useList.js";
import { resolveLookupItemLabel } from "./crudLookupFieldLabelSupport.js";
import { inferCrudLookupJsonApiTransport } from "./crudJsonApiTransportSupport.js";
import { asPlainObject } from "../support/scopeHelpers.js";
import { resolveQueryParamsInput } from "../support/listQueryParamSupport.js";
import { normalizeLookupRequestQueryParamsMap } from "../internal/crudListFilterLookupSupport.js";
import { useJskitText } from "../../i18n.js";

const { t } = useJskitText();

function normalizeQueryKeyPrefix(value) {
  const source = Array.isArray(value) ? value : [];
  return source
    .map((entry) => normalizeText(entry))
    .filter(Boolean);
}

function normalizeLookupValue(value) {
  if (value == null) {
    return "";
  }

  return String(value);
}

function createLookupItem(item = {}, entry = {}) {
  const sourceRecord = asPlainObject(item);
  const value = normalizeLookupValue(sourceRecord[entry.valueKey]);
  const label = resolveLookupItemLabel(item, entry.labelKey) || value;
  return {
    value,
    label: String(label ?? ""),
    record: sourceRecord
  };
}

// The selected value and, when the record carries its hydrated lookup, that lookup's label. Without a label the only
// title would be the raw id, so the label stays empty and the caller reads the record by id.
function resolveSelectedLookup(selectedValue, selectedRecord = {}, entry = {}) {
  if (selectedValue == null || selectedValue === "") {
    return null;
  }

  const sourceRecord = asPlainObject(selectedRecord);
  const sourceLookups = asPlainObject(sourceRecord[entry.lookupContainerKey]);
  const hydratedLookup = asPlainObject(sourceLookups[entry.fieldKey]);
  const hydratedValue = hydratedLookup[entry.valueKey];
  const value = normalizeLookupValue(
    hydratedValue == null || hydratedValue === "" ? selectedValue : hydratedValue
  );
  if (!value) {
    return null;
  }

  return {
    value,
    label: resolveLookupItemLabel(hydratedLookup, entry.labelKey),
    record: hydratedLookup
  };
}

/**
 * The options of a form's lookup fields, one server-searched page each. `requestQueryParams` narrows a field's options
 * on the server by its key: `{ roomId: () => ({ buildingId: formState.buildingId, bookable: true }) }` lists only the
 * chosen building's bookable rooms, and follows the building as it changes. Each entry is an object (its values may be refs), a ref, or
 * a function of `{ surfaceId, scopeParamValue, ownershipFilter }`, as useList's requestQueryParams.
 * @param {object} [options]
 */
function createCrudLookupFieldRuntime({
  formFields = [],
  recordIdParam = "recordId",
  queryKeyPrefix = [],
  placementSourcePrefix = "",
  lookupContainerKey = "lookups",
  requestQueryParams = {}
} = {}) {
  const runtimes = new Map();
  const normalizedRequestQueryParams = normalizeLookupRequestQueryParamsMap(requestQueryParams);
  const normalizedRecordIdParam = normalizeText(recordIdParam) || "recordId";
  const normalizedPlacementSourcePrefix = normalizeText(placementSourcePrefix);
  const normalizedQueryKeyPrefix = normalizeQueryKeyPrefix(queryKeyPrefix);
  const defaultLookupContainerKey = normalizeCrudLookupContainerKey(lookupContainerKey, {
    context: "createCrudLookupFieldRuntime lookupContainerKey"
  });

  for (const field of Array.isArray(formFields) ? formFields : []) {
    const key = normalizeText(field?.key);
    const rawRelation = field?.relation;
    if (!key || !rawRelation || typeof rawRelation !== "object" || Array.isArray(rawRelation) || runtimes.has(key)) {
      continue;
    }

    const relationKind = normalizeText(rawRelation.kind).toLowerCase();
    const namespace =
      normalizeCrudLookupNamespace(rawRelation.namespace) ||
      normalizeCrudLookupNamespace(rawRelation.apiPath);
    if (relationKind !== "lookup" || !namespace) {
      continue;
    }
    const explicitApiPath = normalizeCrudLookupApiPath(rawRelation.apiPath);
    const apiPath = explicitApiPath || resolveCrudLookupApiPathFromNamespace(namespace);
    const transport = inferCrudLookupJsonApiTransport({
      namespace,
      apiPath
    });
    // A relation without valueKey keys its records by id, as every other lookup reader does.
    const valueKey = normalizeText(rawRelation.valueKey) || "id";
    const labelKey = normalizeText(rawRelation.labelKey);
    const relationLookupContainerKey = normalizeCrudLookupContainerKey(rawRelation.containerKey, {
      defaultValue: defaultLookupContainerKey,
      context: `createCrudLookupFieldRuntime formFields["${key}"].relation.containerKey`
    });
    const relationSurfaceId = normalizeSurfaceId(rawRelation.surfaceId);
    const fieldRequestQueryParams = Object.hasOwn(normalizedRequestQueryParams, key)
      ? normalizedRequestQueryParams[key]
      : null;
    const fieldPlacementSource = normalizedPlacementSourcePrefix
      ? `${normalizedPlacementSourcePrefix}.${key}`
      : `lookup.${key}`;
    const fieldQueryKeyFactory = (part) => (surfaceId = "", scopeParamValue = "") => [
      ...normalizedQueryKeyPrefix,
      key,
      ...(part ? [part] : []),
      String(surfaceId || ""),
      String(scopeParamValue || "")
    ];

    // A lookup field shows no load error of its own, so a network failure of its options shows as the shell's
    // request recovery banner.
    const runtime = useList({
      ...(relationSurfaceId ? { surfaceId: relationSurfaceId } : {}),
      apiSuffix: apiPath,
      requestRecovery: true,
      ...(transport ? { transport } : {}),
      queryKeyFactory: fieldQueryKeyFactory(""),
      search: {
        enabled: true,
        queryParam: "q"
      },
      ...(fieldRequestQueryParams ? { requestQueryParams: fieldRequestQueryParams } : {}),
      placementSource: fieldPlacementSource,
      fallbackLoadError: t("jskit.http.crud.lookup.optionsLoadFailed", { path: apiPath }),
      recordIdParam: normalizedRecordIdParam,
      recordIdSelector: (item = {}) => item[valueKey],
      viewUrlTemplate: "",
      editUrlTemplate: ""
    });

    // The options are one page. A selected value past it, with no hydrated label, is read by id so the field shows
    // its label; only an id the server does not return stays unlisted (the field's "Unavailable option"). The list
    // filters by `id`, so a relation keyed by another field has no such read.
    const unlabeledSelectedValue = ref("");
    const selectedRuntime = valueKey === "id"
      ? useList({
          ...(relationSurfaceId ? { surfaceId: relationSurfaceId } : {}),
          apiSuffix: apiPath,
          requestRecovery: true,
          ...(transport ? { transport } : {}),
          readEnabled: computed(() => Boolean(unlabeledSelectedValue.value)),
          queryKeyFactory: fieldQueryKeyFactory("__selected__"),
          requestQueryParams: (context) => ({
            ...resolveQueryParamsInput(fieldRequestQueryParams, context),
            id: [unlabeledSelectedValue.value]
          }),
          placementSource: `${fieldPlacementSource}.selected`,
          fallbackLoadError: t("jskit.http.crud.lookup.optionsLoadFailed", { path: apiPath }),
          recordIdParam: normalizedRecordIdParam,
          recordIdSelector: (item = {}) => item.id,
          viewUrlTemplate: "",
          editUrlTemplate: ""
        })
      : null;

    runtimes.set(key, {
      runtime,
      selectedRuntime,
      unlabeledSelectedValue,
      fieldKey: key,
      lookupContainerKey: relationLookupContainerKey,
      valueKey,
      labelKey
    });
  }

  function resolveLookupItems(fieldKey = "", options = {}) {
    const key = normalizeText(fieldKey);
    const entry = runtimes.get(key);
    if (!entry) {
      return [];
    }

    const items = (Array.isArray(entry.runtime.items) ? entry.runtime.items : [])
      .map((item) => createLookupItem(item, entry));

    const selected = resolveSelectedLookup(options.selectedValue, options.selectedRecord, entry);
    if (!selected || items.some((item) => item.value === selected.value)) {
      return items;
    }
    if (selected.label) {
      return [selected, ...items];
    }
    if (!entry.selectedRuntime) {
      return items;
    }

    if (entry.unlabeledSelectedValue.value !== selected.value) {
      entry.unlabeledSelectedValue.value = selected.value;
    }
    const readRecord = (Array.isArray(entry.selectedRuntime.items) ? entry.selectedRuntime.items : [])
      .find((item) => normalizeLookupValue(asPlainObject(item).id) === selected.value);
    return readRecord ? [createLookupItem(readRecord, entry), ...items] : items;
  }

  function resolveLookupLoading(fieldKey = "") {
    const key = normalizeText(fieldKey);
    const entry = runtimes.get(key);
    if (!entry) {
      return false;
    }

    // The by-id read of a selected value past the options page counts too, so the field does not call that record
    // "Unavailable option" before the read answers.
    const selectedReadLoading = Boolean(entry.unlabeledSelectedValue.value) &&
      Boolean(entry.selectedRuntime?.isInitialLoading || entry.selectedRuntime?.isFetching);
    return Boolean(entry.runtime.isInitialLoading || entry.runtime.isFetching || selectedReadLoading);
  }

  function resolveLookupSearch(fieldKey = "") {
    const key = normalizeText(fieldKey);
    const entry = runtimes.get(key);
    if (!entry) {
      return "";
    }

    return String(entry.runtime.searchQuery || "");
  }

  function setLookupSearch(fieldKey = "", searchValue = "") {
    const key = normalizeText(fieldKey);
    const entry = runtimes.get(key);
    if (!entry) {
      return;
    }

    entry.runtime.searchQuery = String(searchValue || "");
  }

  return Object.freeze({
    resolveLookupItems,
    resolveLookupLoading,
    resolveLookupSearch,
    setLookupSearch
  });
}

export { createCrudLookupFieldRuntime };
