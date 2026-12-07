import { createPackageTestKnex } from "@jskit-ai/resource-runtime/test";
import { listSearchCases } from "./support/listSearchCases.js";

// A like search on the run's database: SQLite in memory, or MySQL, MariaDB or PostgreSQL with DB_CLIENT and TEST_DB_NAME.
listSearchCases((t) => createPackageTestKnex(t, { environment: process.env }));
