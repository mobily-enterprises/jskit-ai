import { computed, ref, unref } from "vue";
import { useJskitText } from "../i18n.js";

/**
 * The state and action of asking for a link that confirms the signed-in person's email address (SecuritySection), with
 * POST /api/settings/security/email/confirm. It is offered only where the account's security status says
 * `emailConfirmed: false`; a status that says it is confirmed, or says nothing about it, offers nothing. Once sent,
 * `announce` says the address the link went to, and `confirmationUrl` keeps the link where the answer carries it
 * (development and tests, where no email is sent). A refusal goes to `report` in the server's words.
 * @param {object} options
 * @param {() => Promise<{ email?: string, confirmationUrl?: string } | null | undefined>} options.request Sends the request.
 * @param {import("vue").Ref<object | null> | object | null} [options.securityStatus] The account's security status.
 * @param {(message: string) => void} options.report Shows a refusal.
 * @param {(message: string) => void} options.announce Shows that the link was sent.
 */
function useConfirmEmailAddress({ request, securityStatus = null, report, announce }) {
  const { t, serverMessage } = useJskitText();
  const needed = computed(() => unref(securityStatus)?.emailConfirmed === false);
  const sending = ref(false);
  const confirmationUrl = ref("");

  /** Sends one link, however often Send a confirmation link is pressed while it runs. */
  async function sendLink() {
    if (sending.value) return;
    sending.value = true;
    try {
      const answer = await request();
      confirmationUrl.value = String(answer?.confirmationUrl || "");
      announce(t("jskit.users.security.confirmationSent", { email: String(answer?.email || "") }));
    } catch (refusal) {
      report(serverMessage(refusal, t("jskit.users.security.confirmationFailed")));
    } finally {
      sending.value = false;
    }
  }

  return { needed, sending, confirmationUrl, sendLink };
}

export { useConfirmEmailAddress };
