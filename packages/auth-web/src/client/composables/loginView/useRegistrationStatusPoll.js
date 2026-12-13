import { onBeforeUnmount, onMounted } from "vue";

// How often a waiting tab asks whether its email has been confirmed, while it is shown and waiting.
const STATUS_POLL_MS = 4000;

/**
 * Runs `check` every few seconds while `waiting` is true and the page is shown: a tab waiting for its email moves on
 * once the email is confirmed elsewhere. Showing the page again checks at once (useSessionRecheckOnShow).
 * @param {() => unknown} check
 * @param {import("vue").Ref<boolean>} waiting
 */
export function useRegistrationStatusPoll(check, waiting) {
  let timer = 0;

  function checkWhileWaiting() {
    if (waiting.value && document.visibilityState === "visible") {
      check();
    }
  }

  onMounted(() => {
    timer = window.setInterval(checkWhileWaiting, STATUS_POLL_MS);
  });

  onBeforeUnmount(() => {
    window.clearInterval(timer);
  });
}
