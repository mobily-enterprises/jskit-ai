import test from "node:test";
import knexFactory from "knex";
import { requireTestDatabase } from "../src/server/testDatabases.js";
import {
  nextRunDropsWhatAKilledRunLeft,
  runLeavesOnlyItsDatabaseAndSnapshot,
  runTouchesNoOtherSessionsDatabases
} from "./support/copyCleanup.js";

// On MySQL and MariaDB, on TEST_DB_NAME itself and the names a database user is granted for it (`<name>_0` to the copies
// and `<name>_a` to `_z`), beside DB_NAME, the connected database (DB_HOST, DB_PORT, DB_USER and DB_PASSWORD). Another
// session's test database is BROWSER_TEST_DB_NAME where one is set; otherwise another test database the user is granted
// with its snapshot (a host that grants each test database's names alone), or a name beside TEST_DB_NAME where it may
// make any (CI's root).
const name = () => requireTestDatabase(process.env);
const options = (extra = {}) => ({ client: "mysql2", environment: { ...process.env, DB_CLIENT: "mysql2", DATABASE_URL: "" },
  name: name(), ...extra });

test("a run on MySQL or MariaDB drops its copies and spares when it ends, leaving TEST_DB_NAME and its snapshot _0", async (context) => {
  await runLeavesOnlyItsDatabaseAndSnapshot(context, options());
});

test("a run on MySQL or MariaDB drops the copies a killed run left before it makes its own", async (context) => {
  await nextRunDropsWhatAKilledRunLeft(context, options());
});

/** Another test database name this user may make, with its `_0` snapshot, that is not TEST_DB_NAME's or DB_NAME. */
async function otherTestDatabase() {
  if (process.env.BROWSER_TEST_DB_NAME?.trim()) return process.env.BROWSER_TEST_DB_NAME.trim();
  const knex = knexFactory({ client: "mysql2", connection: { host: process.env.DB_HOST, port: Number(process.env.DB_PORT) || 3306,
    user: process.env.DB_USER, password: process.env.DB_PASSWORD }, pool: { min: 0, max: 1 } });
  try {
    const grants = (await knex.raw("SHOW GRANTS"))[0].map((row) => String(Object.values(row)[0]));
    if (grants.some((grant) => /^GRANT ALL PRIVILEGES ON \*\.\*/u.test(grant))) return `${name()}_peer`;
    const granted = new Set(grants.map((grant) => /ON `([^`]+)`\.\*/u.exec(grant)?.[1]?.replaceAll("\\_", "_")).filter(Boolean));
    return [...granted].find((database) => database !== name() && database !== process.env.DB_NAME &&
      !database.startsWith(`${name()}_`) && granted.has(`${database}_0`) && granted.has(`${database}_1`) && granted.has(`${database}_b`));
  } finally {
    await knex.destroy();
  }
}

test("a run on MySQL or MariaDB never touches another session's test databases, nor a copy a test has claimed", async (context) => {
  const other = await otherTestDatabase();
  if (!other) throw new Error("This test needs DB_USER to make another test database beside TEST_DB_NAME, with its _0, _1 and _b: " +
    "set BROWSER_TEST_DB_NAME, or grant one.");
  await runTouchesNoOtherSessionsDatabases(context, options({ other }));
});
