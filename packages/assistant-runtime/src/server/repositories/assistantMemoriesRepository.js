import { toIso } from "./repositoryPersistenceUtils.js";

/**
 * A workspace's assistant memory as its readers see it; a workspace whose memory was never saved reads as revision 0
 * and an empty note.
 * @param {Record<string, any> | null} record
 */
function mapMemoryRecord(record) {
  const revision = Number(record?.revision || 0);
  return {
    revision,
    text: revision > 0 ? String(record.text || "") : "",
    updatedAt: revision > 0 && record.updatedAt ? toIso(record.updatedAt) : null,
    updatedByUserId: revision > 0 && record.updatedByUserId != null ? String(record.updatedByUserId) : null,
    updatedByName: revision > 0 && record.updatedByName ? String(record.updatedByName) : null
  };
}

/**
 * Each workspace's assistant memory, on the assistantMemories table, one row per workspace. A save is conditional: it
 * writes only while the row still holds the revision its caller read, so of two saves against one revision, on one
 * server or two, exactly one is written.
 * @param {object} dependencies
 * @param {import("@jskit-ai/resource-runtime/server/types").ResourceHandle} dependencies.memories
 * @param {(reason: string) => import("@jskit-ai/resource-runtime/server/types").SystemContext} dependencies.systemContext
 */
function createRepository({ memories, systemContext }) {
  const context = systemContext("a workspace's assistant memory, reached by the workspace id once its caller checked the person's membership");

  /** The workspace's memory. */
  async function read(workspaceId) {
    return mapMemoryRecord(await memories.get(String(workspaceId), {}, { context, missing: "skip" }));
  }

  /**
   * Writes the workspace's whole memory as the revision after `expectedRevision`, while the row still holds that
   * revision, and answers the memory written; null when the row no longer holds it (someone saved first).
   * @param {unknown} workspaceId
   * @param {{ expectedRevision: number, text: string, updatedByUserId: string, updatedByName: string }} change
   */
  async function write(workspaceId, { expectedRevision, text, updatedByUserId, updatedByName }) {
    const id = String(workspaceId);
    // A workspace's first save finds its row in place, at revision 0, whichever server makes it.
    await memories.createMany([{ id, text: "", revision: 0 }], { context, onConflict: { keys: ["id"], action: "ignore" } });
    const memory = { text, revision: expectedRevision + 1, updatedByUserId, updatedByName: updatedByName || null,
      updatedAt: new Date().toISOString() };
    const written = await memories.patch(id, memory, { context, onlyIf: { revision: expectedRevision }, missing: "skip", returning: "id" });
    return written === null ? null : mapMemoryRecord(memory);
  }

  return Object.freeze({
    read,
    write
  });
}

export { createRepository };
