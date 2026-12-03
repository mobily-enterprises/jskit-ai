import assert from "node:assert/strict";
import { createSqlConversationStorage } from "../../src/server/sqlConversationStorage.js";

// About 1 MiB of UTF-8 in two- and three-byte characters: many times a TEXT column's 64 KiB.
const DRAFT = "Réservé ✓ 中文 € ".repeat(41_943);

/**
 * Saves a turn whose answer carries a 1 MiB multibyte withdrawn draft through the SQL conversation storage, as the
 * runtime's final save does, and reads it back whole from a storage with nothing cached.
 * @param {{ conversations: any, messages: any }} store
 */
export async function largeWithdrawnDraft(store) {
  assert.ok(Buffer.byteLength(DRAFT) > 1024 * 1024 - 32);
  const repositories = { conversationsRepository: store.conversations, messagesRepository: store.messages };
  const storage = createSqlConversationStorage(repositories);
  const conversation = await store.conversations.create({ createdByUserId: "1", surfaceId: "assistant", metadata: {} });
  const at = "2026-12-03T09:41:00.000Z";
  const withdrawn = { text: DRAFT, check: "unsupported" };
  const turnId = await storage.write(conversation.id, async transaction => {
    const id = await transaction.nextTurnId();
    await transaction.appendMessage(id, { role: "user", messageId: "book", text: "Book Friday at ten.", at });
    await transaction.replaceAssistant(id, { role: "assistant", messageId: "book:reply-1", text: "Friday at ten is booked.", at, withdrawn });
    return id;
  });
  const turn = await createSqlConversationStorage(repositories).read(conversation.id, transaction => transaction.readTurn(turnId));
  const answer = turn.messages.find(message => message.role === "assistant");
  assert.equal(answer.text, "Friday at ten is booked.");
  assert.deepEqual(answer.withdrawn, withdrawn, "The draft is saved whole, with its check");
}
