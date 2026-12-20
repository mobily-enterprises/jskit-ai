import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

// The calendar-cli pattern's script opens its database as the runtime does, from DATABASE_URL through JSKIT's reading
// of it, so the URL's TLS settings are honoured and a setting JSKIT can't follow stops it, named. Before, it handed the
// URL to mysql2, which ignored sslmode and sslrootcert with a warning and connected without TLS.
const EXAMPLE = fileURLToPath(new URL("../patterns/calendar-cli/example/", import.meta.url));

test("the calendar-cli pattern reads DATABASE_URL's TLS settings as the runtime does", async () => {
  const environment = {
    ...process.env,
    APP_ENV: "development",
    DATABASE_URL: "mysql://user:pass@127.0.0.1:1/calendar?sslmode=verify-ful",
    CONNECTOR_STORAGE_KEY: Buffer.alloc(32, 1).toString("base64"),
    CONNECTOR_APPLICATION_ID: "app",
    CONNECTOR_SUBJECT_ID: "me"
  };
  for (const name of ["DB_CLIENT", "DB_HOST", "DB_PORT", "DB_NAME", "DB_USER", "DB_PASSWORD", "DB_SSLMODE", "DB_SSLROOTCERT"]) {
    delete environment[name];
  }
  const run = promisify(execFile)(process.execPath, ["scripts/calendar.js", "status"], { cwd: EXAMPLE, env: environment, timeout: 20_000 });
  await assert.rejects(run, (error) => /DATABASE_URL's sslmode is "verify-ful"; it must be one of/u.test(error.stderr));
});
