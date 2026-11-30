/**
 * @typedef {object} InboxMessage
 * @property {string} id
 * @property {string} fromName
 * @property {string} receivedAt
 * @property {string} bodyText The email's plain text, as stored.
 */

/**
 * @typedef {object} InboxMessages
 * @property {(threadId: string, options: { context: object }) => Promise<{ id: string, subject: string, messages: InboxMessage[] }>} readThread
 * @property {(messageId: string, options: { context: object }) => Promise<InboxMessage>} readMessage
 */

/**
 * @typedef {object} Inbox
 * @property {(input: { threadId: string }, options: { context: object }) => Promise<object>} readThread
 * @property {(input: { messageId: string, offset: number }, options: { context: object }) => Promise<object>} readMessageText
 */

export {};
