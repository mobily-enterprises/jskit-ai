import assert from "node:assert/strict";
import test from "node:test";
import { postgresCopyStrategy } from "../src/server/testDatabaseSnapshots.js";

test("a PostgreSQL copy is made file by file only where the server skips its disk flushes", () => {
  // fsync off (a test server's usual setting): FILE_COPY, the faster copy there.
  assert.equal(postgresCopyStrategy({ version: "180006", fsync: "off" }), " STRATEGY FILE_COPY");
  assert.equal(postgresCopyStrategy({ version: "150000", fsync: "off" }), " STRATEGY FILE_COPY");
  // fsync on: FILE_COPY checkpoints and flushes every file it copies, so the default, WAL_LOG, is kept.
  assert.equal(postgresCopyStrategy({ version: "180006", fsync: "on" }), "");
  // Before PostgreSQL 15 there is no choice to make.
  assert.equal(postgresCopyStrategy({ version: "140011", fsync: "off" }), "");
});
