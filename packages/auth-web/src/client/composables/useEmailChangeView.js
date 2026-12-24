import { computed, onMounted, ref } from "vue";
import { useWebPlacementContext } from "@jskit-ai/shell-web/client/placement";
import { confirmEmailChangeLink } from "../runtime/emailChangeLink.js";
import { landingPath } from "../lib/landingPath.js";
import { useJskitText } from "../i18n.js";

/**
 * The email change page without its look: it confirms the link it was opened with once (`status` "checking", then
 * "done" or "error"), and `message` says what happened: the new email, or, for an address confirmation's link, that the
 * account's address is confirmed. `continueTo` is where its Continue goes, where a sign-in lands without a returnTo:
 * `fallbackReturnTo`, else the root of the app's default surface, never a website at the web root `/`.
 * `DefaultEmailChangeView` renders it in Material 3; an app with its own design system renders it in its own
 * (`@jskit-ai/auth-web/client/composables/useEmailChangeView`).
 * @param {{ fallbackReturnTo?: string }} [options]
 */
export function useEmailChangeView({ fallbackReturnTo = "" } = {}) {
  const { serverMessage, t } = useJskitText();
  const { context: placementContext } = useWebPlacementContext();
  const continueTo = computed(() => landingPath(placementContext.value, fallbackReturnTo));
  const status = ref("checking");
  const message = ref("");

  async function confirmLink() {
    const result = await confirmEmailChangeLink(window.location.href);
    // The link works once: it leaves the address bar and the history.
    window.history.replaceState(window.history.state, "", window.location.pathname);
    status.value = result.status === "done" ? "done" : "error";
    if (result.status === "done") {
      const doneKey = result.confirmed ? "jskit.auth.emailChange.addressConfirmed" : "jskit.auth.emailChange.done";
      message.value = t(doneKey, { email: result.email });
    } else if (result.status === "missing") {
      message.value = t("jskit.auth.emailChange.linkMissing");
    } else {
      message.value = serverMessage(result.error, t("jskit.auth.emailChange.failed"));
    }
  }

  onMounted(confirmLink);

  return { status, message, continueTo };
}
