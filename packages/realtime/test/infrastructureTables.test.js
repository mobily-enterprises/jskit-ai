import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { REALTIME_INFRASTRUCTURE_TABLES } from "@jskit-ai/realtime/server/runtime";

// An app's "every table has an owner" test names the tables realtime keeps outside table resources from this list.
test("REALTIME_INFRASTRUCTURE_TABLES lists exactly the tables realtime declares it owns", async () => {
  const manifest = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
  assert.deepEqual([...REALTIME_INFRASTRUCTURE_TABLES], manifest.jskit.metadata.jskit.tableOwnership.tables.map((table) => table.tableName));
});
