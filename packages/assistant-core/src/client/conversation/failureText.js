import { useJskitText } from "../i18n.js";

const { serverMessage, t, formatDateTime } = useJskitText();

// A stopped turn's sentence, by who stopped it, and the same sentence with the stop's moment.
const STOP_SENTENCES = Object.freeze({
  person: ["assistant.conversation.stoppedBy", "jskit.assistant.conversation.stoppedByAt"],
  someone: ["assistant.conversation.stoppedBySomeone", "jskit.assistant.conversation.stoppedBySomeoneAt"],
  message: ["assistant.conversation.stoppedByMessage", "jskit.assistant.conversation.stoppedByMessageAt"],
  someoneMessage: ["assistant.conversation.stoppedBySomeoneMessage", "jskit.assistant.conversation.stoppedBySomeoneMessageAt"],
  application: ["assistant.conversation.stoppedByApplication", "jskit.assistant.conversation.stoppedByApplicationAt"],
  shutdown: ["assistant.conversation.stoppedOnClose", "jskit.assistant.conversation.stoppedOnCloseAt"]
});

/**
 * A failure's text in the active language (serverMessage). A stopped turn's also says when it stopped, from its
 * `stopped` field ({ by, name?, at }), in the viewer's own time zone. Every client shows a failure through this, so each
 * shows a stop's time the same way.
 * @param {{ message?: string, messageCode?: string, messageParams?: Record<string, string>,
 *   stopped?: { by: string, name?: string, at: string } }} failure
 * @returns {string}
 */
function failureText(failure) {
  const shown = serverMessage(failure);
  const stopped = failure?.stopped;
  const unnamed = stopped?.name === undefined;
  const kind = stopped?.by === "person" && unnamed ? "someone" : stopped?.by === "message" && unnamed ? "someoneMessage"
    : String(stopped?.by || "");
  const [code, withTime] = Object.hasOwn(STOP_SENTENCES, kind) ? STOP_SENTENCES[kind] : [];
  const params = failure.messageParams || {};
  if (!code || failure.messageCode !== code || typeof stopped.at !== "string" || Number.isNaN(Date.parse(stopped.at)) ||
    shown !== t(`jskit.${code}`, params)) return shown;
  return t(withTime, { ...params, time: formatDateTime(stopped.at, { dateStyle: "medium", timeStyle: "short" }) });
}

export { failureText };
