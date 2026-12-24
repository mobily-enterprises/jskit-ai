import { createSchema } from "json-rest-schema";
import { createCursorListValidator, RECORD_ID_PATTERN } from "@jskit-ai/kernel/shared/validators";
import {
  createSchemaDefinition,
  defineApiContract
} from "@jskit-ai/resource-core/shared/apiContract";
import { ASSISTANT_ATTACHMENT_ID_MAX_LENGTH, ASSISTANT_ATTACHMENT_MAX_ITEMS } from "./conversation/attachments.js";
import { ASSISTANT_CONVERSATION_STATUSES } from "./support/conversationStatus.js";

const MAX_INPUT_CHARS = 8000;
const MAX_PAGE_SIZE = 200;
const MAX_MESSAGE_PAGE_SIZE = 500;

const attachmentIdsField = {
  type: "array", required: false, maxItems: ASSISTANT_ATTACHMENT_MAX_ITEMS,
  items: { type: "string", minLength: 1, maxLength: ASSISTANT_ATTACHMENT_ID_MAX_LENGTH }
};
const clientContextSchema = createSchema({
  locale: {
    type: "string",
    required: false,
    maxLength: 64
  },
  timezone: {
    type: "string",
    required: false,
    maxLength: 64
  }
});

// The page the person had open as they sent a message: a hint about what they mean, never permission.
const pageContextRecordSchema = createSchema({
  type: { type: "string", required: true, minLength: 1, maxLength: 64 },
  id: { type: "string", required: true, minLength: 1, maxLength: 64 },
  label: { type: "string", required: false, maxLength: 200 }
});
const pageContextSchema = createSchema({
  path: { type: "string", required: false, maxLength: 2048 },
  title: { type: "string", required: false, maxLength: 200 },
  records: { type: "array", required: false, maxItems: 10, items: pageContextRecordSchema }
});

const chatStreamBodySchema = createSchema({
  attachmentIds: attachmentIdsField,
  integrationId: { type: "string", required: false, minLength: 1, maxLength: 128 },
  messageId: {
    type: "string",
    required: true,
    minLength: 1,
    maxLength: 128
  },
  conversationId: {
    type: "string",
    required: false,
    minLength: 1,
    pattern: RECORD_ID_PATTERN
  },
  input: {
    type: "string",
    required: true,
    minLength: 1,
    maxLength: MAX_INPUT_CHARS
  },
  clientContext: {
    type: "object",
    required: false,
    schema: clientContextSchema
  },
  pageContext: {
    type: "object",
    required: false,
    schema: pageContextSchema
  }
});

const conversationsListQuerySchema = createSchema({
  cursor: {
    type: "id",
    required: false
  },
  limit: {
    type: "number",
    required: false,
    min: 1,
    max: MAX_PAGE_SIZE
  },
  // A filter outside the conversation statuses is refused: the list never drops it and lists everything.
  status: {
    type: "string",
    required: false,
    enum: [...ASSISTANT_CONVERSATION_STATUSES]
  }
});

const conversationRecordFields = {
  id: {
    type: "string",
    required: true,
    minLength: 1,
    pattern: RECORD_ID_PATTERN
  },
  workspaceId: {
    type: "string",
    required: true,
    nullable: true,
    minLength: 1,
    pattern: RECORD_ID_PATTERN
  },
  title: {
    type: "string",
    required: true
  },
  createdByUserId: {
    type: "string",
    required: true,
    nullable: true,
    minLength: 1,
    pattern: RECORD_ID_PATTERN
  },
  status: {
    type: "string",
    required: true
  },
  provider: {
    type: "string",
    required: true
  },
  model: {
    type: "string",
    required: true
  },
  surfaceId: {
    type: "string",
    required: true
  },
  startedAt: {
    type: "string",
    required: true,
    minLength: 1
  },
  endedAt: {
    type: "string",
    required: true,
    nullable: true,
    minLength: 1
  },
  messageCount: {
    type: "integer",
    required: true,
    min: 0
  },
  metadata: {
    type: "object",
    required: true,
    additionalProperties: true
  },
  createdAt: {
    type: "string",
    required: true,
    minLength: 1
  },
  updatedAt: {
    type: "string",
    required: true,
    minLength: 1
  }
};

const conversationRecordSchema = createSchema(conversationRecordFields);

// A list's conversation: the record without its runtime metadata, which only a read of the conversation needs.
const { metadata: _metadata, ...conversationListItemFields } = conversationRecordFields;
const conversationListItemSchema = createSchema(conversationListItemFields);

const messageRecordSchema = createSchema({
  id: {
    type: "string",
    required: true,
    minLength: 1,
    pattern: RECORD_ID_PATTERN
  },
  conversationId: {
    type: "string",
    required: true,
    minLength: 1,
    pattern: RECORD_ID_PATTERN
  },
  workspaceId: {
    type: "string",
    required: true,
    nullable: true,
    minLength: 1,
    pattern: RECORD_ID_PATTERN
  },
  seq: {
    type: "integer",
    required: true,
    min: 1
  },
  role: {
    type: "string",
    required: true,
    minLength: 1
  },
  kind: {
    type: "string",
    required: true,
    minLength: 1
  },
  clientMessageSid: {
    type: "string",
    required: true
  },
  actorUserId: {
    type: "string",
    required: true,
    nullable: true,
    minLength: 1,
    pattern: RECORD_ID_PATTERN
  },
  contentText: {
    type: "string",
    required: true,
    nullable: true
  },
  createdAt: {
    type: "string",
    required: true,
    minLength: 1
  },
  metadata: {
    type: "object",
    required: true,
    additionalProperties: true
  }
});

const conversationMessagesParamsSchema = createSchema({
  conversationId: {
    type: "id",
    required: true
  }
});

const conversationMessagesQuerySchema = createSchema({
  page: {
    type: "number",
    required: false,
    min: 1
  },
  pageSize: {
    type: "number",
    required: false,
    min: 1,
    max: MAX_MESSAGE_PAGE_SIZE
  }
});

const conversationMessagesListOutputSchema = createSchema({
  page: {
    type: "integer",
    required: true,
    min: 1
  },
  pageSize: {
    type: "integer",
    required: true,
    min: 1
  },
  total: {
    type: "integer",
    required: true,
    min: 0
  },
  totalPages: {
    type: "integer",
    required: true,
    min: 1
  },
  conversation: {
    type: "object",
    required: true,
    schema: conversationRecordSchema
  },
  entries: {
    type: "array",
    required: true,
    items: messageRecordSchema
  }
});

const assistantConversationOutputValidator = createSchemaDefinition(conversationRecordSchema, "replace");
// One conversation of a list, as the conversations list route answers each item: the record without its metadata.
const assistantConversationListItemOutputValidator = createSchemaDefinition(conversationListItemSchema, "replace");

const assistantContract = defineApiContract({
  namespace: "assistant",
  operations: {
    chatStream: {
      method: "POST",
      body: chatStreamBodySchema
    },
    conversationsList: {
      method: "GET",
      query: conversationsListQuerySchema,
      output: createCursorListValidator(assistantConversationListItemOutputValidator)
    },
    conversationMessagesList: {
      method: "GET",
      params: conversationMessagesParamsSchema,
      query: conversationMessagesQuerySchema,
      output: conversationMessagesListOutputSchema
    }
  }
});

export {
  MAX_INPUT_CHARS,
  MAX_MESSAGE_PAGE_SIZE,
  attachmentIdsField,
  assistantContract,
  assistantConversationListItemOutputValidator,
  assistantConversationOutputValidator
};
