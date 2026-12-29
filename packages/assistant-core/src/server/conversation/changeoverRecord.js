/**
 * Readers of the host's changeover record, the delivery record `createConversationChangeover` reads and writes.
 * Each takes the parsed record, or null or undefined when the host stores none, and reads records shaped as
 * earlier releases stored them (no `seenThrough`, a completed `rewind`, no `replacement`) the same way.
 */

function changeoverRecord(record) {
  if (record === null || record === undefined) return null;
  if (typeof record !== "object" || Array.isArray(record)) {
    throw new TypeError("A changeover record is an object, or null or undefined when none is stored.");
  }
  return record;
}

/**
 * The delivery attempt the engine has not yet confirmed.
 * @param {object | null | undefined} record
 * @param {string} engineId
 * @returns {object | null}
 */
export function changeoverPending(record, engineId) {
  return changeoverRecord(record)?.engines?.[engineId]?.pending ?? null;
}

/**
 * Every engine's unconfirmed delivery attempt, each with its engine id.
 * @param {object | null | undefined} record
 * @returns {Array<{ engineId: string } & object>}
 */
export function changeoverPendingMessages(record) {
  return Object.entries(changeoverRecord(record)?.engines || {})
    .filter(([, binding]) => binding?.pending)
    .map(([engineId, binding]) => ({ engineId, ...binding.pending }));
}

/**
 * Whether the engine delivered the conversation's last turn, so it needs no catch-up; true when no record is stored.
 * @param {object | null | undefined} record
 * @param {string} engineId
 * @returns {boolean}
 */
export function changeoverCaughtUp(record, engineId) {
  const value = changeoverRecord(record);
  return !value || value.lastEngine === engineId;
}

/**
 * The native conversation replacement in progress or last accepted.
 * @param {object | null | undefined} record
 * @returns {object | null}
 */
export function changeoverReplacement(record) {
  return changeoverRecord(record)?.replacement ?? null;
}

/**
 * Whether a prepared replacement still waits for its briefing to be delivered.
 * @param {object | null | undefined} record
 * @returns {boolean}
 */
export function changeoverBriefingPending(record) {
  return changeoverReplacement(record)?.status === "ready";
}

/**
 * The native conversations replacements retired, as a copy.
 * @param {object | null | undefined} record
 * @returns {object[]}
 */
export function changeoverRetiredConversations(record) {
  return [...(changeoverRecord(record)?.retiredConversations ?? [])];
}
