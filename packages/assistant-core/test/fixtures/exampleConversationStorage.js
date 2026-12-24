import { createConversationTranscript, createMemoryConversationStorage } from "../../src/server/conversation/index.js";

// The conversation example's `ASSISTANT_STORAGE_MODULE`: memory storage already holding
// `EXAMPLE_HISTORY_TURNS` answered turns of about a kilobyte each.
export async function createStorage() {
  const storage = createMemoryConversationStorage();
  const transcript = createConversationTranscript({ storage });
  const scope = "example:local-user:conversation";
  for (let index = 0; index < Number(process.env.EXAMPLE_HISTORY_TURNS || 0); index += 1) {
    const turn = await transcript.writeConversationUserMessage(scope, { messageId: `history-${index}`, text: `Earlier question ${index} ${"q".repeat(500)}` });
    await transcript.upsertConversationAssistantMessage(scope, { turnId: turn.turnId, text: `Earlier answer ${index} ${"a".repeat(500)}` });
  }
  return storage;
}
