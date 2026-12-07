import { createPackageTestKnex } from "@jskit-ai/database-runtime/server/testDatabases";
import { twoServerCases } from "./support/twoServerCases.js";

// Two hub servers sharing one MySQL or MariaDB database: a lettered copy of TEST_DB_NAME, dropped after each test.
twoServerCases((context) => createPackageTestKnex(context, { environment: { ...process.env, DB_CLIENT: "mysql2" } }));
