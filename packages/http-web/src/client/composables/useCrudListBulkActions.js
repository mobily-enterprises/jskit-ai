import { computed, ref } from "vue";
import { defineCrudListBulkActions } from "../bulkActions.js";
import { emptyRecord } from "./support/scopeHelpers.js";
import {
  normalizeListActionKey,
  resolveListActionBaseContext,
  resolveListActionFlag,
  resolveListRecordId,
  selectListRecordId
} from "../support/crudListActionSupport.js";

/**
 * @param {import("../types.js").CrudListBulkActionDefinition[]} [actions]
 * @param {import("../types.js").CrudListActionOptions} [options]
 */
function useCrudListBulkActions(actions = [], {
  resolveRecordId = selectListRecordId,
  resolveContext = emptyRecord
} = {}) {
  const normalizedActions = defineCrudListBulkActions(actions);
  const selectedIds = ref([]);
  const selectedRecordMap = new Map();
  const executingActionKey = ref("");
  // An action with confirmLabel waits here until the person confirms it: one click must not run a destructive action
  // over every selected record.
  const pendingConfirmation = ref(null);

  const selectedCount = computed(() => selectedIds.value.length);
  const hasSelection = computed(() => selectedCount.value > 0);
  const hasActions = computed(() => normalizedActions.length > 0);

  function getRecordId(record = {}, index = 0) {
    return resolveListRecordId(record, index, resolveRecordId);
  }

  function setRecordSelected(record = {}, index = 0, selected = true) {
    const recordId = getRecordId(record, index);
    if (!recordId) {
      return;
    }

    const nextIds = new Set(selectedIds.value);
    if (selected) {
      nextIds.add(recordId);
      selectedRecordMap.set(recordId, record);
    } else {
      nextIds.delete(recordId);
      selectedRecordMap.delete(recordId);
    }

    selectedIds.value = Array.from(nextIds);
  }

  function isRecordSelected(record = {}, index = 0) {
    const recordId = getRecordId(record, index);
    return recordId ? selectedIds.value.includes(recordId) : false;
  }

  function setVisibleSelected(records = [], selected = true) {
    for (const [index, record] of (Array.isArray(records) ? records : []).entries()) {
      setRecordSelected(record, index, selected);
    }
  }

  function allVisibleSelected(records = []) {
    const visibleRecords = Array.isArray(records) ? records : [];
    return visibleRecords.length > 0 && visibleRecords.every((record, index) => isRecordSelected(record, index));
  }

  function someVisibleSelected(records = []) {
    return (Array.isArray(records) ? records : []).some((record, index) => isRecordSelected(record, index));
  }

  function clearSelection() {
    selectedIds.value = [];
    selectedRecordMap.clear();
  }

  function findAction(actionOrKey = "") {
    const actionKey = normalizeListActionKey(actionOrKey);
    return normalizedActions.find((action) => action.key === actionKey) || null;
  }

  function isActionExecuting(actionOrKey = "") {
    const actionKey = normalizeListActionKey(actionOrKey);
    return Boolean(actionKey && executingActionKey.value === actionKey);
  }

  function isActionDisabled(actionOrKey = "") {
    const action = findAction(actionOrKey);
    if (!action || !hasSelection.value || executingActionKey.value) {
      return true;
    }
    return Boolean(resolveListActionFlag(action.disabled, () => ({
      selectedIds: selectedIds.value.slice(),
      selectedRecords: Array.from(selectedRecordMap.values()),
      action
    })));
  }

  async function runAction(action) {
    executingActionKey.value = action.key;
    try {
      return await action.run({
        ...resolveListActionBaseContext(resolveContext),
        action,
        ids: selectedIds.value.slice(),
        selectedIds: selectedIds.value.slice(),
        selectedRecords: Array.from(selectedRecordMap.values()),
        clearSelection
      });
    } finally {
      executingActionKey.value = "";
    }
  }

  /** Runs the action, or, when it has confirmLabel, holds it in pendingConfirmation until confirmPending(). */
  async function execute(actionOrKey = "") {
    const action = findAction(actionOrKey);
    if (!action || !action.run || isActionDisabled(action)) {
      return null;
    }
    if (action.confirmLabel) {
      pendingConfirmation.value = action;
      return null;
    }

    return runAction(action);
  }

  async function confirmPending() {
    const action = pendingConfirmation.value;
    pendingConfirmation.value = null;
    if (!action || !action.run || isActionDisabled(action)) {
      return null;
    }

    return runAction(action);
  }

  function cancelPending() {
    pendingConfirmation.value = null;
  }

  return {
    actions: normalizedActions,
    selectedIds,
    selectedCount,
    hasActions,
    hasSelection,
    executingActionKey,
    setRecordSelected,
    isRecordSelected,
    setVisibleSelected,
    allVisibleSelected,
    someVisibleSelected,
    clearSelection,
    findAction,
    isActionDisabled,
    isActionExecuting,
    execute,
    pendingConfirmation,
    confirmPending,
    cancelPending
  };
}

export { useCrudListBulkActions };
