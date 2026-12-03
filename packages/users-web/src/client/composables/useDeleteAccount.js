import { ref } from "vue";
import { useSecondFactorStepUp } from "@jskit-ai/auth-web/client/composables/useSecondFactorStepUp";
import { useJskitText } from "../i18n.js";

/**
 * The state and actions of deleting the signed-in person's own account (DeleteAccountSection): the password (empty for
 * an account that signs in with Google or Apple, which needs a recent sign-in instead), then DELETE /api/account. An
 * account with an authenticator app confirms its code first (`secondFactor`, bound to SecondFactorDialog), and one
 * linked to Apple asks the phone's Apple sheet for a fresh code, which revokes it at Apple. A refusal about the
 * password shows beside its field; any other goes to `report` (the shell's snackbar), in the server's words, never a
 * sheet's own.
 * @param {object} options
 * @param {(body: object) => Promise<unknown>} options.request Sends DELETE /api/account with the body.
 * @param {(provider: string) => Promise<string>} options.reauthorizeNatively A fresh authorization code from the phone's
 *   own sheet, or "" where there is none.
 * @param {() => Promise<unknown>} options.forgetAppCredentials Forgets an app's tokens; nothing on the web.
 * @param {() => void} options.leave Leaves the deleted account's pages.
 * @param {(message: string) => void} options.report Shows a refusal that is not about the password.
 */
function useDeleteAccount({ request, reauthorizeNatively, forgetAppCredentials, leave, report }) {
  const { t, serverMessage, fieldErrorMessages } = useJskitText();
  const secondFactor = useSecondFactorStepUp();
  const confirming = ref(false);
  const password = ref("");
  const deleting = ref(false);
  const passwordError = ref("");

  function clear() {
    password.value = "";
    passwordError.value = "";
  }

  function start() {
    clear();
    confirming.value = true;
  }

  function cancel() {
    confirming.value = false;
    clear();
  }

  /** A fresh Apple code, or the server's refusal asking for one when the sheet gives none or fails. */
  async function appleCode(refusal) {
    const code = await reauthorizeNatively("apple").catch(() => "");
    if (!code) throw refusal;
    return code;
  }

  /** Deletes the account once, however often Confirm is pressed while it runs. */
  async function deleteAccount() {
    if (deleting.value) return;
    deleting.value = true;
    passwordError.value = "";
    const body = password.value ? { password: password.value } : {};
    try {
      await secondFactor.run(async () => {
        try {
          await request(body);
        } catch (refusal) {
          if (refusal?.code !== "auth.local.account.appleReauthRequired") throw refusal;
          await request({ ...body, appleAuthorizationCode: await appleCode(refusal) });
        }
      });
      // Inside an app its tokens are forgotten; on the web this does nothing.
      await forgetAppCredentials().catch(() => {});
      leave();
    } catch (refusal) {
      passwordError.value = fieldErrorMessages(refusal).password || "";
      if (!passwordError.value) report(serverMessage(refusal, t("jskit.users.deleteAccount.failed")));
    } finally {
      deleting.value = false;
    }
  }

  return { confirming, password, deleting, passwordError, secondFactor, start, cancel, deleteAccount };
}

export { useDeleteAccount };
