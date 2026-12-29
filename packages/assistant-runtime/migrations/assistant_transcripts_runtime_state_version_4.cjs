// A conversation's runtime state (metadata.runtime, inside assistant_conversations.metadata_json) opens only at
// version 4 after @jskit-ai/assistant-core 0.2.174, which stored version 3; the runtime now refuses a version 3 record at
// open (conversation_storage_version). This migration converts each stored version 3 record with the offline upgrade
// the refusal names, upgradeConversationRuntimeState, and writes a row back only when the upgrade changed it. A version
// 3 conversion never reads the transcript (only a version 2 record takes its last-delivered engine from it), so each
// row is converted from its metadata alone.
//
// Rows left as they were:
// - metadata without a runtime, and version 4 records;
// - version 2 records, which earlier releases already refused at open and whose upgrade needs the conversation's
//   transcript;
// - a version 3 record the upgrade refuses (conversation_runtime_upgrade_unavailable, as for both a preparing
//   replacement and a successor waiting for its briefing). It is still refused at open, with the message that names
//   the upgrade, and the run goes on. One warning per run lists each such conversation with the upgrade's reason, so
//   the operator who runs the migrations sees which ones need inspecting; failing the run would hold back every other
//   conversation, and every other migration, for records that need a person anyway.
//
// metadata_json is the repository's JSON.stringify of the metadata, so a version 3 record always contains
// `"version":3`: the read asks only for rows that contain it, a page of PAGE_SIZE at a time in id order, and the
// decision is taken on the parsed record. Knex runs a migration in one transaction, so its writes commit together.
//
// Knex runs a directory's migrations in file name order, which puts this one after assistant_transcripts_initial.
const TABLE = "assistant_conversations";
const PAGE_SIZE = 500;

exports.up = async function up(knex) {
  const [{ upgradeConversationRuntimeState }, { parseJsonObject }] = await Promise.all([
    import("@jskit-ai/assistant-core/server/conversation"),
    import("@jskit-ai/assistant-core/shared")
  ]);
  const refused = [];
  for (let after = null; ;) {
    const query = knex(TABLE).select("id", "metadata_json").where("metadata_json", "like", "%\"version\":3%");
    const rows = await (after === null ? query : query.where("id", ">", after)).orderBy("id").limit(PAGE_SIZE);
    for (const row of rows) {
      const metadata = parseJsonObject(row.metadata_json);
      if (metadata.runtime?.version !== 3) continue;
      let upgraded;
      try {
        upgraded = upgradeConversationRuntimeState({ metadata, conversationLog: [] });
      } catch (error) {
        if (error?.code !== "conversation_runtime_upgrade_unavailable") throw error;
        refused.push(`conversation ${row.id}: ${error.message}`);
        continue;
      }
      if (upgraded.changed) await knex(TABLE).where({ id: row.id }).update({ metadata_json: JSON.stringify(upgraded.metadata) });
    }
    if (rows.length < PAGE_SIZE) break;
    after = rows.at(-1).id;
  }
  if (refused.length) {
    console.warn(`${refused.length} assistant conversation(s) keep their version 3 runtime state, which the offline upgrade ` +
      `(upgradeConversationRuntimeState) refused, and are refused at open until their records are inspected:\n${refused.join("\n")}`);
  }
};

// Version 4 records stay version 4: no transform back to version 3 exists, and earlier releases refuse them at open.
exports.down = async function down() {};
