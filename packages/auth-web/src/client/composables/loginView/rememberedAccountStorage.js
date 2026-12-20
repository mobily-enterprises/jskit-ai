import { normalizeEmailAddress, maskEmail } from "./identityHelpers.js";
import { pageWindow } from "../../browser.js";
import { useJskitText } from "../../i18n.js";

function resolveLocalStorage() {
  const storage = pageWindow()?.localStorage;
  if (!storage) {
    return null;
  }

  try {
    const probeKey = "__auth_hint_probe__";
    storage.setItem(probeKey, "1");
    storage.removeItem(probeKey);
    return storage;
  } catch {
    return null;
  }
}

function createRememberedAccountHint({ email: accountEmail, displayName, maskedEmail, lastUsedAt } = {}) {
  const normalizedEmail = normalizeEmailAddress(accountEmail);
  if (!normalizedEmail) {
    return null;
  }

  const normalizedDisplayName = String(displayName || "").trim() || normalizedEmail.split("@")[0] ||
    useJskitText().t("jskit.auth.login.rememberedAccount.defaultName");
  const normalizedMaskedEmail =
    normalizedEmail.includes("@") && !maskedEmail ? maskEmail(normalizedEmail) : String(maskedEmail || "").trim();

  return {
    email: normalizedEmail,
    displayName: normalizedDisplayName,
    maskedEmail: normalizedMaskedEmail,
    lastUsedAt: String(lastUsedAt || new Date().toISOString())
  };
}

function readRememberedAccountHint() {
  const storage = resolveLocalStorage();
  if (!storage) {
    return null;
  }

  try {
    const rawValue = storage.getItem("auth.rememberedAccount");
    if (!rawValue) {
      return null;
    }
    const parsed = JSON.parse(rawValue);
    // Only an account the person chose to remember ("Remember me on this device") is offered: a record without
    // `chosen` was kept by an earlier release, ticked by default, and is removed.
    if (parsed?.chosen !== true) {
      storage.removeItem("auth.rememberedAccount");
      return null;
    }
    return createRememberedAccountHint(parsed);
  } catch {
    return null;
  }
}

function writeRememberedAccountHint(hint) {
  const storage = resolveLocalStorage();
  if (!storage || !hint) {
    return;
  }

  try {
    storage.setItem(
      "auth.rememberedAccount",
      JSON.stringify({
        email: hint.email,
        displayName: hint.displayName,
        maskedEmail: hint.maskedEmail,
        lastUsedAt: hint.lastUsedAt,
        chosen: true
      })
    );
  } catch {
    // best effort only
  }
}

function clearRememberedAccountHint() {
  const storage = resolveLocalStorage();
  if (!storage) {
    return;
  }

  try {
    storage.removeItem("auth.rememberedAccount");
  } catch {
    // best effort only
  }
}

export {
  createRememberedAccountHint,
  readRememberedAccountHint,
  writeRememberedAccountHint,
  clearRememberedAccountHint
};
