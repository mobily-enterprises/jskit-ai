const ASSISTANT_CONVERSATION_SUBSCRIBE = "assistant.conversation.subscribe";
const ASSISTANT_CONVERSATION_UNSUBSCRIBE = "assistant.conversation.unsubscribe";
const ASSISTANT_CONVERSATION_EVENT = "assistant.conversation.event";
// A shared conversation changed: a person's message was saved or an answer ended. Ids only; readers read it again.
const ASSISTANT_CONVERSATION_CHANGED = "assistant.conversation.changed";
// A subscriber that missed a stream part asks for the whole stream again.
const ASSISTANT_CONVERSATION_RESYNC = "assistant.conversation.resync";

export {
  ASSISTANT_CONVERSATION_SUBSCRIBE,
  ASSISTANT_CONVERSATION_UNSUBSCRIBE,
  ASSISTANT_CONVERSATION_EVENT,
  ASSISTANT_CONVERSATION_CHANGED,
  ASSISTANT_CONVERSATION_RESYNC
};
