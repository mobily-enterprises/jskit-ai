import { createSchema } from "json-rest-schema";

const ACTION_READ_THREAD = "inbox.threads.read";
const ACTION_READ_MESSAGE_TEXT = "inbox.messages.read_text";
// How much of each email's text a conversation read gives the model. The rest of a longer email is read on with
// ACTION_READ_MESSAGE_TEXT, so the longest conversation's first parts fit the assistant's result limit.
const EMAIL_TEXT_PART = 2000;

/** The fields every inbox query shares, spread first into each definition. */
const INBOX_QUERY = Object.freeze({
  version: 1,
  kind: "query",
  channels: ["api", "automation"],
  surfaces: ["app"]
});

const INBOX_READ = Object.freeze({ require: "all", permissions: ["inbox.read"] });

// An email's text is never trimmed: a part may start or end with a space, and a trimmed start would move every offset.
const threadMessage = createSchema({
  id: { type: "string", required: true },
  fromName: { type: "string", required: true },
  receivedAt: { type: "string", required: true },
  bodyText: { type: "string", noTrim: true, required: true }
});

const threadInput = Object.freeze({ schema: createSchema({ threadId: { type: "string", required: true } }) });
const threadOutput = Object.freeze({
  schema: createSchema({
    id: { type: "string", required: true },
    subject: { type: "string", required: true },
    messages: { type: "array", required: true, items: threadMessage }
  }),
  mode: "replace"
});
const messageTextInput = Object.freeze({
  schema: createSchema({
    messageId: { type: "string", required: true },
    offset: { type: "integer", min: 0, defaultTo: 0 }
  })
});
const messageTextOutput = Object.freeze({
  schema: createSchema({
    messageId: { type: "string", required: true },
    text: { type: "string", noTrim: true, required: true },
    offset: { type: "integer", required: true },
    nextOffset: { type: "integer", nullable: true, required: true },
    total: { type: "integer", required: true }
  }),
  mode: "replace"
});

/** @param {{ inbox: import("./types.js").Inbox }} dependencies */
function createInboxActions({ inbox }) {
  return Object.freeze([
    Object.freeze({
      ...INBOX_QUERY,
      id: ACTION_READ_THREAD,
      input: threadInput,
      output: threadOutput,
      permission: INBOX_READ,
      extensions: {
        assistant: {
          description: "Read one inbox conversation: its subject and each email's sender, date and text.",
          longText: {
            "messages[].bodyText": {
              partLength: EMAIL_TEXT_PART,
              readAction: ACTION_READ_MESSAGE_TEXT,
              input: (message) => ({ messageId: message.id })
            }
          }
        }
      },
      execute: (input, context) => inbox.readThread(input, { context })
    }),
    Object.freeze({
      ...INBOX_QUERY,
      id: ACTION_READ_MESSAGE_TEXT,
      input: messageTextInput,
      output: messageTextOutput,
      permission: INBOX_READ,
      extensions: {
        assistant: { description: "Read one email's text from an offset, such as the rest of an email a conversation read gave in part." }
      },
      execute: (input, context) => inbox.readMessageText(input, { context })
    })
  ]);
}

export { ACTION_READ_MESSAGE_TEXT, ACTION_READ_THREAD, createInboxActions };
