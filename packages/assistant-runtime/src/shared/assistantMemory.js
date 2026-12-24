// A workspace's assistant memory: one note the assistant reads on every turn of a surface that opts in
// (`assistantServer.<surfaceId>.memory: "workspace"`), and rewrites whole, as the workspace's members do.

// The most characters the note holds, after trimming.
const ASSISTANT_MEMORY_MAX_CHARACTERS = 8000;

// The note changed: the realtime event carries its new revision only, never its text, and an open memory dialog
// (useAssistantMemory) reads it again.
const ASSISTANT_MEMORY_CHANGED = "assistant.memory.changed";

export { ASSISTANT_MEMORY_CHANGED, ASSISTANT_MEMORY_MAX_CHARACTERS };
