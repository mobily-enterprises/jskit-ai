import { readTextPart } from "@jskit-ai/assistant-core/server";

// How much of an email's text one read-on part holds.
const MESSAGE_TEXT_PART = 16_000;

/** @param {{ messages: import("./types.js").InboxMessages }} dependencies */
function createInbox({ messages }) {
  /**
   * One conversation as its screen and the assistant read it: each email's plain text, never its HTML, which says
   * the same in many times the characters.
   * @param {{ threadId: string }} input
   * @param {{ context: object }} options
   */
  async function readThread({ threadId }, { context }) {
    const thread = await messages.readThread(threadId, { context });
    return Object.freeze({
      id: thread.id,
      subject: thread.subject,
      messages: thread.messages.map(({ id, fromName, receivedAt, bodyText }) => Object.freeze({ id, fromName, receivedAt, bodyText }))
    });
  }

  /**
   * One email's text from `offset`: the same stored text whose first part the conversation read gave, so the
   * offset its Rest pointer names is where this part starts.
   * @param {{ messageId: string, offset: number }} input
   * @param {{ context: object }} options
   */
  async function readMessageText({ messageId, offset }, { context }) {
    const message = await messages.readMessage(messageId, { context });
    return Object.freeze({ messageId: message.id, ...readTextPart(message.bodyText, offset, MESSAGE_TEXT_PART) });
  }

  return Object.freeze({ readThread, readMessageText });
}

export { createInbox };
