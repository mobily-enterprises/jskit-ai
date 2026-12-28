import { readdir } from "node:fs/promises";
import { createRequire } from "node:module";
import Fastify from "fastify";
import createKnex from "knex";
import { freePort } from "../../../../tooling/testUtils/ports.mjs";
import { createOidcIssuer } from "../../src/server/issuer.js";

const MIGRATIONS_DIRECTORY = new URL("../../migrations/", import.meta.url);
const require = createRequire(import.meta.url);

const REGISTRATION_TOKEN = "test-registration-token-0123456789abcdef";
const OWNER_EMAIL = "owner@example.test";
const silentLogger = { info() {}, warn(...args) { if (process.env.HUB_TEST_DEBUG) console.warn(...args); }, error(...args) { if (process.env.HUB_TEST_DEBUG) console.error(...args); }, debug() {} };

/** Runs every migration of the package in the order Knex runs them, as `npm run db:migrate` does. */
async function migrateHub(knex) {
  const names = (await readdir(MIGRATIONS_DIRECTORY)).filter((name) => name.endsWith(".cjs")).sort();
  for (const name of names) await require(new URL(name, MIGRATIONS_DIRECTORY).pathname).up(knex);
}

async function createDatabase() {
  const knex = createKnex({
    client: "better-sqlite3",
    connection: { filename: ":memory:" },
    useNullAsDefault: true,
    pool: { min: 1, max: 1 }
  });
  await migrateHub(knex);
  return knex;
}

function createCapturingMailer() {
  const sent = [];
  return {
    sent,
    configured: true,
    async send(message) {
      sent.push(message);
    },
    lastLink() {
      const text = sent.at(-1)?.text || "";
      return /https?:\/\/\S+/u.exec(text.split("\n").reverse().find((line) => line.includes("http")) || "")?.[0] || "";
    }
  };
}

/**
 * Starts a real hub on a loopback port with an in-memory database. `restart`
 * builds a fresh hub process on the same database and address.
 */
async function startHub({ env = {}, knex = null, port = null, now, googleEndpoints, fetchImpl, appRoot, catalogs, logger = silentLogger } = {}) {
  const database = knex || (await createDatabase());
  const listenPort = port || (await freePort());
  const mailer = createCapturingMailer();
  const issuerUrl = `http://127.0.0.1:${listenPort}`;
  const app = Fastify({ logger: false, forceCloseConnections: true });
  // Every answer closes its connection, so no client holds a kept-alive socket to a hub that stops: a restarted hub on
  // the same port then takes every request at once, without waiting for clients to notice the old hub's closed sockets.
  app.addHook("onRequest", async (_request, reply) => {
    reply.raw.setHeader("connection", "close");
  });
  let issuer;
  try {
    issuer = await createOidcIssuer({
      knex: database,
      env: {
        APP_ENV: "test",
        APP_PUBLIC_URL: issuerUrl,
        OIDC_HUB_SECRET: "a-test-hub-secret-that-is-long-enough-0123456789",
        OIDC_HUB_REGISTRATION_TOKEN: REGISTRATION_TOKEN,
        OIDC_HUB_OWNER_EMAIL: OWNER_EMAIL,
        ...env
      },
      logger,
      mailer,
      now,
      appRoot,
      catalogs,
      googleEndpoints,
      fetchImpl
    });
    await issuer.mount(app);
    await app.listen({ port: listenPort, host: "127.0.0.1" });
  } catch (error) {
    // A hub that fails to start releases what it opened, so the test fails at once instead of waiting on them.
    await issuer?.close();
    await app.close();
    if (!knex) await database.destroy();
    throw error;
  }
  return {
    app,
    issuer,
    knex: database,
    mailer,
    url: issuerUrl,
    port: listenPort,
    async stop({ keepDatabase = false } = {}) {
      await issuer.close();
      await app.close();
      if (!keepDatabase) await database.destroy();
    },
    async restart() {
      await this.stop({ keepDatabase: true });
      return startHub({ env, knex: database, port: listenPort, now, googleEndpoints, fetchImpl, appRoot, catalogs, logger });
    }
  };
}

export { OWNER_EMAIL, REGISTRATION_TOKEN, createDatabase, freePort, migrateHub, silentLogger, startHub };
