import { createSchema } from "json-rest-schema";
import { deepFreeze } from "@jskit-ai/kernel/shared/support/deepFreeze";
import { composeSchemaDefinitions } from "@jskit-ai/kernel/shared/validators";
import { ASSISTANT_MEMORY_MAX_CHARACTERS } from "../shared/assistantMemory.js";

// The workspace comes from the route, or, for the model's tools, from its turn (the tool catalogue fills it in).
const assistantMemoryReadInput = deepFreeze({
  schema: createSchema({
    workspaceSlug: { type: "string", required: false, lowercase: true, minLength: 1, maxLength: 160 }
  })
});

// A save: the whole note, trimmed, and the revision its writer read.
const assistantMemoryWriteBody = deepFreeze({
  schema: createSchema({
    expectedRevision: { type: "integer", required: true, min: 0, max: Number.MAX_SAFE_INTEGER },
    text: { type: "string", required: true, maxLength: ASSISTANT_MEMORY_MAX_CHARACTERS }
  }),
  mode: "create"
});

const assistantMemoryWriteInput = composeSchemaDefinitions([assistantMemoryReadInput, assistantMemoryWriteBody], {
  mode: "create", context: "assistant-runtime memory save input"
});

// The memory as every reader gets it; a workspace whose memory was never saved reads as revision 0 and empty.
const assistantMemoryOutput = deepFreeze({
  schema: createSchema({
    revision: { type: "integer", required: true },
    text: { type: "string", required: true, noTrim: true },
    updatedAt: { type: "string", required: true, nullable: true },
    updatedByUserId: { type: "string", required: true, nullable: true },
    updatedByName: { type: "string", required: true, nullable: true }
  }),
  mode: "replace"
});

export { assistantMemoryOutput, assistantMemoryReadInput, assistantMemoryWriteBody, assistantMemoryWriteInput };
