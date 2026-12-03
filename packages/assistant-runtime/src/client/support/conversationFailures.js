import { useJskitText } from "../i18n.js";

const { serverMessage, t, formatDateTime } = useJskitText();
// A stopped turn's sentence, by who stopped it, and the same sentence with the stop's moment, which the viewer reads in
// their own time zone.
const STOP_SENTENCES = Object.freeze({
  person: ["assistant.conversation.stoppedBy", "jskit.assistant.runtime.request.stoppedBy"],
  application: ["assistant.conversation.stoppedByApplication", "jskit.assistant.runtime.request.stoppedByApplication"],
  shutdown: ["assistant.conversation.stoppedOnClose", "jskit.assistant.runtime.request.stoppedOnClose"]
});

/**
 * Whether a conversation failure means the viewer lost access to it.
 * @param {{ status?: number, statusCode?: number }} error
 */
function isAccessDenied(error) {
  return [401, 403].includes(Number(error.status || error.statusCode));
}

/**
 * A failure in the active language when its code or messageCode is JSKIT's English; otherwise its message as sent. A
 * stopped turn's failure also says when it stopped, from its `stopped` field, in the viewer's time zone.
 * @param {any} failure
 * @param {string} [fallback] The text for a failure without a message.
 */
function failureMessage(failure, fallback = "") {
  if (!failure?.message) return fallback;
  const shown = serverMessage(failure);
  // A stop's fields say when it stopped: shown only with the stop's own sentence, as the catalog has it.
  const [code, withTime] = Object.hasOwn(STOP_SENTENCES, failure.stopped?.by) ? STOP_SENTENCES[failure.stopped.by] : [];
  const at = failure.stopped?.at;
  const params = failure.messageParams || {};
  if (!code || failure.messageCode !== code || typeof at !== "string" || Number.isNaN(Date.parse(at)) ||
    shown !== t(`jskit.${code}`, params)) return shown;
  return t(withTime, { ...params, time: formatDateTime(at, { dateStyle: "medium", timeStyle: "short" }) });
}

/**
 * A refused result's error text, read like a failure's message.
 * @param {any} result
 */
function resultError(result) {
  return failureMessage({ ...result, message: result?.error });
}

export { failureMessage, isAccessDenied, resultError };
