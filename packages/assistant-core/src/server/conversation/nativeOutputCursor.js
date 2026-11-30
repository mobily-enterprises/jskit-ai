/**
 * A scoped (temporary) conversation's native output cursor, which its record keeps as
 * `nativeOutput: { conversationId, settled, lastId }`: the native conversation it describes, how many of that
 * conversation's messages are settled (each saved, or one that is never saved), and the identity of the last of them
 * (`nativeOutputKey`). A read gives its engine `after: { settled, lastId }`. An engine that can return only the
 * messages from that one on returns them with `fromCursor: true`; otherwise it returns them all.
 */

/** The identity a native message keeps from read to read: its output's when it has one, as a drained live block does. */
export function nativeOutputKey(message) {
  return message?.outputId || message?.id || "";
}

/**
 * A native read's messages from the cursor's message on. `messages` are the conversation's messages in order; with
 * `anywhere`, they are its newest ones, read back to the cursor's message from a history that only grows, so the
 * message is found wherever it is among them. Otherwise it must be at its settled place: an insertion before it
 * shows as a shifted cursor, and the read returns every message.
 * @param {object[]} messages
 * @param {{ settled?: number, lastId?: string } | undefined} after
 * @param {{ anywhere?: boolean }} [options]
 */
export function messagesFromCursor(messages, after, { anywhere = false } = {}) {
  if (!after?.lastId) return { messages };
  const index = anywhere ? messages.findLastIndex(message => nativeOutputKey(message) === after.lastId) : after.settled - 1;
  return index >= 0 && nativeOutputKey(messages[index]) === after.lastId
    ? { messages: messages.slice(index), fromCursor: true } : { messages };
}
