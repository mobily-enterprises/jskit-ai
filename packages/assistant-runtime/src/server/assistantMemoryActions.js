import { ASSISTANT_MEMORY_MAX_CHARACTERS } from "../shared/assistantMemory.js";
import { assistantMemoryOutput, assistantMemoryReadInput, assistantMemoryWriteInput } from "./assistantMemorySchemas.js";

/** @typedef {import("./types.js").AssistantMemories} AssistantMemories */

// Outside the "assistant." prefix the tool catalogue keeps out of every surface's tools, so the model reaches them as
// assistant_memory_read and assistant_memory_write; the HTTP routes run the same actions.
const ACTION_READ_ASSISTANT_MEMORY = "assistant_memory.read";
const ACTION_WRITE_ASSISTANT_MEMORY = "assistant_memory.write";

/**
 * The actions of the workspace's assistant memory, on the surfaces that keep it: the dialog's routes run them, and the
 * model reaches them as tools. Each runs as its caller: a member of the workspace, with the workspace their request or
 * turn resolved.
 * @param {object} dependencies
 * @param {AssistantMemories} dependencies.memories
 * @param {string[]} dependencies.surfaces The surfaces that keep the memory.
 */
function createAssistantMemoryActions({ memories, surfaces }) {
  const memoryAction = Object.freeze({
    version: 1,
    channels: Object.freeze(["api", "automation", "internal"]),
    surfaces: Object.freeze([...surfaces])
  });
  return Object.freeze([
    Object.freeze({
      ...memoryAction,
      kind: "query",
      id: ACTION_READ_ASSISTANT_MEMORY,
      input: assistantMemoryReadInput,
      output: assistantMemoryOutput,
      permission: { require: "authenticated" },
      extensions: {
        assistant: {
          description: "Read this workspace's memory as it is now: its text and revision. Read it before rewriting the " +
            "memory when a save was refused because the memory changed.",
          alwaysAvailable: true
        }
      },
      execute: (input, context) => memories.read(input, { context })
    }),
    Object.freeze({
      ...memoryAction,
      kind: "command",
      id: ACTION_WRITE_ASSISTANT_MEMORY,
      input: assistantMemoryWriteInput,
      output: assistantMemoryOutput,
      permission: { require: "authenticated" },
      extensions: {
        assistant: {
          description: "Rewrite this workspace's memory whole: text replaces the entire note, so rewrite it from the latest " +
            "note, and expectedRevision is the revision that note had. A save is refused when the memory changed since. Keep " +
            `it short (at most ${ASSISTANT_MEMORY_MAX_CHARACTERS} characters) and never store secrets, credentials, ` +
            "environment values or private data.",
          alwaysAvailable: true,
          priority: true,
          destructive: true
        }
      },
      execute: (input, context) => memories.write(input, { context })
    })
  ]);
}

export { ACTION_READ_ASSISTANT_MEMORY, ACTION_WRITE_ASSISTANT_MEMORY, createAssistantMemoryActions };
