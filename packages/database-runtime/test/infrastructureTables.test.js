import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { DATABASE_RUNTIME_INFRASTRUCTURE_TABLES } from "@jskit-ai/database-runtime/server/database";

// An app's "every table has an owner" test names the tables database-runtime keeps outside table resources from this list.
test("DATABASE_RUNTIME_INFRASTRUCTURE_TABLES lists exactly the tables database-runtime declares it owns", async () => {
  const manifest = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
  assert.deepEqual([...DATABASE_RUNTIME_INFRASTRUCTURE_TABLES], manifest.jskit.metadata.jskit.tableOwnership.tables.map((table) => table.tableName));
});
