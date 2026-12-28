#!/usr/bin/env node
import { createKnexMigrationConfigFromApp } from "@jskit-ai/database-runtime/server/knexMigrationConfig";
import createKnex from "knex";
import { runOidcIssuerCli } from "../src/server/cli.js";

function loadDotEnv() {
  try {
    process.loadEnvFile(".env");
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
}

async function withKnex(work) {
  const config = await createKnexMigrationConfigFromApp({ client: process.env.DB_CLIENT || "mysql2", environment: process.env });
  const knex = createKnex({ client: config.client, connection: config.connection });
  try {
    return await work(knex);
  } finally {
    await knex.destroy();
  }
}

process.exitCode = await runOidcIssuerCli(process.argv.slice(2), {
  env: process.env,
  cwd: process.cwd(),
  loadDotEnv,
  withKnex,
  log: (line) => console.log(line),
  error: (line) => console.error(line)
}).catch((error) => {
  console.error(error?.message || String(error));
  return 1;
});
