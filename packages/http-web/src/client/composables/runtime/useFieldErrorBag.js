import { reactive } from "vue";

function normalizeFieldErrorKeys(keys) {
  return Array.isArray(keys)
    ? keys.map((entry) => String(entry || "").trim()).filter(Boolean)
    : [];
}

/**
 * @param {string[]} [keys] The only fields the bag holds; any field when empty.
 * @param {{ shownKeys?: string[] }} [options] `shownKeys`: the fields of `keys` the screen draws, by default all of
 *   them. The bag holds the errors of the others too, but does not name them as shown.
 */
function useFieldErrorBag(keys = [], { shownKeys } = {}) {
  const normalizedKeys = normalizeFieldErrorKeys(keys);
  const hasFixedKeys = normalizedKeys.length > 0;
  const drawnKeys = shownKeys === undefined
    ? normalizedKeys
    : normalizeFieldErrorKeys(shownKeys).filter((key) => normalizedKeys.includes(key));
  const errors = reactive(
    Object.fromEntries(normalizedKeys.map((key) => [key, ""]))
  );

  function clear() {
    const keysToClear = hasFixedKeys ? normalizedKeys : Object.keys(errors);
    for (const key of keysToClear) {
      errors[key] = "";
    }
  }

  function apply(source = {}) {
    const fieldErrorMap = source && typeof source === "object" ? source : {};
    if (hasFixedKeys) {
      for (const key of normalizedKeys) {
        errors[key] = String(fieldErrorMap[key] || "");
      }
      return;
    }

    clear();
    for (const [field, message] of Object.entries(fieldErrorMap)) {
      const key = String(field || "").trim();
      if (!key) {
        continue;
      }
      errors[key] = String(message || "");
    }
  }

  function set(field, message) {
    const key = String(field || "").trim();
    if (!key) {
      return;
    }
    if (hasFixedKeys && !(key in errors)) {
      return;
    }
    errors[key] = String(message || "");
  }

  // The fields that show an error: with fixed fields, those of them the screen draws holding one. A bag that holds any
  // field does not know which of them the screen draws, so it names none.
  function shownFields() {
    return hasFixedKeys ? drawnKeys.filter((key) => errors[key]) : [];
  }

  return {
    errors,
    clear,
    apply,
    set,
    shownFields
  };
}

export { normalizeFieldErrorKeys, useFieldErrorBag };
