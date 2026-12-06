import { computed, reactive, ref, unref } from "vue";
import { useJskitText } from "../i18n.js";

const FIELDS = Object.freeze(["currentPassword", "newPassword", "confirmPassword"]);
// Local auth's wrong current password: a 401 with no field, which belongs beside the current password.
const CURRENT_PASSWORD_INVALID = "auth.local.password.currentInvalid";

/**
 * What the Security section shows for an account, from its security status's password method:
 * "change" the form, "notSet" for an account without a password (it signs in with a linked account), "disabled" for
 * one whose password sign-in is turned off, and "unavailable" where the sign-in has no passwords at all. Without a
 * status the form shows, and the server refuses what it can't do. The form always asks for the current password: every
 * provider checks it on POST /api/settings/security/change-password, whatever the method's requiresCurrentPassword says.
 * @param {{ authMethods?: Array<{ id?: string, kind?: string, configured?: boolean, enabled?: boolean }> } | null} securityStatus
 * @returns {"change" | "notSet" | "disabled" | "unavailable"}
 */
function passwordFormMode(securityStatus) {
  if (!securityStatus || !Array.isArray(securityStatus.authMethods)) {
    return "change";
  }
  const method = securityStatus.authMethods.find((entry) => entry?.kind === "password" || entry?.id === "password");
  if (!method) {
    return "unavailable";
  }
  if (method.configured !== true) {
    return "notSet";
  }
  return method.enabled === true ? "change" : "disabled";
}

/**
 * The state and action of changing the signed-in person's password (SecuritySection): the current password, the new one
 * and its confirmation, then POST /api/settings/security/change-password. A confirmation that does not match is shown
 * on its field and sends nothing; each refusal about a field shows beside it, and any other goes to `report` (the
 * shell's snackbar) in the server's words. Once changed, the fields clear and `announce` says the password changed, and
 * that the person's other devices were signed out when the server says it did (`otherSessionsSignedOut`).
 * @param {object} options
 * @param {(body: { currentPassword: string, newPassword: string, confirmPassword: string }) => Promise<unknown>} options.request
 *   Sends the change.
 * @param {import("vue").Ref<object | null> | object | null} [options.securityStatus] The account's security status.
 * @param {(message: string) => void} options.report Shows a refusal that is not about a field.
 * @param {(message: string) => void} options.announce Shows that the password changed.
 */
function useChangePassword({ request, securityStatus = null, report, announce }) {
  const { t, serverMessage, fieldErrorMessages } = useJskitText();
  const mode = computed(() => passwordFormMode(unref(securityStatus)));
  const currentPassword = ref("");
  const newPassword = ref("");
  const confirmPassword = ref("");
  const errors = reactive({ currentPassword: "", newPassword: "", confirmPassword: "" });
  const saving = ref(false);

  function clearErrors() {
    for (const field of FIELDS) errors[field] = "";
  }

  /** Changes the password once, however often Change password is pressed while it runs. */
  async function changePassword() {
    if (saving.value) return;
    clearErrors();
    if (newPassword.value !== confirmPassword.value) {
      errors.confirmPassword = t("jskit.users.security.mismatch");
      return;
    }
    saving.value = true;
    try {
      const answer = await request({
        currentPassword: currentPassword.value,
        newPassword: newPassword.value,
        confirmPassword: confirmPassword.value
      });
      currentPassword.value = "";
      newPassword.value = "";
      confirmPassword.value = "";
      // Other devices are said to be signed out only when the provider did it.
      announce(t(answer?.otherSessionsSignedOut === true ? "jskit.users.security.changedSignedOut" : "jskit.users.security.changed"));
    } catch (refusal) {
      const messages = fieldErrorMessages(refusal);
      for (const field of FIELDS) errors[field] = String(messages[field] || "");
      if (refusal?.code === CURRENT_PASSWORD_INVALID) {
        errors.currentPassword = serverMessage(refusal, t("jskit.users.security.failed"));
      }
      if (!FIELDS.some((field) => errors[field])) {
        report(serverMessage(refusal, t("jskit.users.security.failed")));
      }
    } finally {
      saving.value = false;
    }
  }

  return { mode, currentPassword, newPassword, confirmPassword, errors, saving, changePassword };
}

export { passwordFormMode, useChangePassword };
