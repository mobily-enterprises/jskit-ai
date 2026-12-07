/**
 * A conversation's system prompt with its workspace's assistant memory after everything the person-context prompt
 * composes. The memory is read as each turn starts, so every turn sees the note as it is then; a note that changed
 * gives a changed prompt, which reconfigures the open conversation as a changed instruction does. A surface that does
 * not keep the memory gets the person-context prompt unchanged.
 * @param {object} dependencies
 * @param {import("../types.js").PersonContextPrompt} dependencies.prompt
 * @param {import("../types.js").AssistantMemories} dependencies.memories
 */
function createAssistantMemoryPrompt({ prompt, memories }) {
  /**
   * @param {string} systemPrompt
   * @param {{ conversationId: string, targetSurfaceId: string, context: object, workspace: object | null }} request
   * @param {{ savedPrompt?: string }} [options]
   */
  async function compose(systemPrompt, request, options) {
    const composed = await prompt.compose(systemPrompt, request, options);
    const memory = await memories.promptSection(request);
    return memory ? `${composed}\n\n${memory}` : composed;
  }

  return Object.freeze({
    compose
  });
}

export { createAssistantMemoryPrompt };
