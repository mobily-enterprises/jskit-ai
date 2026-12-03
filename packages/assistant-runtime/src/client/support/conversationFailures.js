import { useJskitText } from "../i18n.js";

const { serverMessage, t, formatDateTime } = useJskitText();
// The stopped-turn sentences that name the stop's moment in UTC, which the viewer reads in their own time zone.
const STOP_MESSAGE_CODES = new Set(["assistant.conversation.stoppedBy", "assistant.conversation.stoppedByApplication",
  "assistant.conversation.stoppedOnClose"]);

/**
 * Whether a conversation failure means the viewer lost access to it.
 * @param {{ status?: number, statusCode?: number }} error
 */
function isAccessDenied(error) {
  return [401, 403].includes(Number(error.status || error.statusCode));
}

/**
 * A failure in the active language when its code or messageCode is JSKIT's English; otherwise its message as sent.
 * @param {any} failure
 * @param {string} [fallback] The text for a failure without a message.
 */
function failureMessage(failure, fallback = "") {
  if (!failure?.message) return fallback;
  const shown = serverMessage(failure);
  const time = failure.messageParams?.time;
  if (!STOP_MESSAGE_CODES.has(failure.messageCode) || Number.isNaN(Date.parse(time)) ||
    shown !== t(`jskit.${failure.messageCode}`, failure.messageParams)) return shown;
  return t(`jskit.${failure.messageCode}`, { ...failure.messageParams, time: formatDateTime(time, { dateStyle: "medium", timeStyle: "short" }) });
}

/**
 * A refused result's error text, read like a failure's message.
 * @param {any} result
 */
function resultError(result) {
  return failureMessage({ ...result, message: result?.error });
}

export { failureMessage, isAccessDenied, resultError };
