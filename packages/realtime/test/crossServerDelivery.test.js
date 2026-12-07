import { createPackageTestKnex } from "@jskit-ai/database-runtime/server/testDatabases";
import { crossServerDeliveryCases } from "./support/crossServerDeliveryCases.js";

// Two servers sharing one SQLite database, in memory.
crossServerDeliveryCases((context) => createPackageTestKnex(context, { environment: { ...process.env, DB_CLIENT: "" } }),
  { laterCommits: false });
