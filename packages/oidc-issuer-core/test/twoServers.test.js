import { createPackageTestKnex } from "@jskit-ai/database-runtime/server/testDatabases";
import { twoServerCases } from "./support/twoServerCases.js";

// Two hub servers sharing one in-memory SQLite database.
twoServerCases((context) => createPackageTestKnex(context, { environment: { ...process.env, DB_CLIENT: "" } }));
