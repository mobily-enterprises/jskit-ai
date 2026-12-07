import { createPackageTestKnex } from "@jskit-ai/database-runtime/server/testDatabases";
import { crossServerDeliveryCases } from "./support/crossServerDeliveryCases.js";

// Two servers sharing one MariaDB/MySQL database: a lettered copy of TEST_DB_NAME the test claims.
crossServerDeliveryCases((context) => createPackageTestKnex(context, { environment: { ...process.env, DB_CLIENT: "mysql2" } }));
