import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import test from "node:test";
import { io as connect } from "socket.io-client";
import { AuthExtensionsProvider } from "@jskit-ai/auth-core/server/providers/AuthExtensionsProvider";
import { hashPassword } from "@jskit-ai/auth-provider-local-core/server/lib/index";
import { AuthLocalProvider } from "@jskit-ai/auth-provider-local-core/server/providers/AuthLocalProvider";
import { createCapabilityRuntime, defineProvider } from "@jskit-ai/kernel/shared/capabilities";
import { EventProvider } from "@jskit-ai/kernel/server/runtime";
import { silentLogger } from "@jskit-ai/kernel/server/runtime/logger";
import { defineTableResource } from "@jskit-ai/resource-core/shared/tableResource";
import { RealtimeProvider } from "@jskit-ai/realtime/server/RealtimeProvider";
import realtimeDeliveries from "../../../realtime/migrations/realtime_deliveries.cjs";
import { AuthLocalDatabaseBackendProvider } from "../../src/server/providers/AuthLocalDatabaseBackendProvider.js";
import { localAuthRuntimeInputs } from "./localAuthRuntime.js";

// A test that hangs fails naming itself, well before the CI job's own 10-minute limit cuts the whole run off. It is a
// hang guard, not a speed target: under a full parallel run, copying a MySQL test database alone took about 23 s.
const TEST_TIMEOUT_MS = 90_000;

// Two servers of one application, each its own runtime with local sign-in on the shared database and realtime over it
// (no Redis), as copies behind a router without sticky routing run. A login that ends on one server ends its sockets
// on the other within a moment, not at realtime's next 30-second pass.

const ENV = Object.freeze({
  APP_ENV: "test",
  APP_PUBLIC_URL: "http://localhost:5173",
  AUTH_LOCAL_SESSION_SECRET: "test-session-secret",
  AUTH_LOCAL_EMAIL_CONFIRMATION: "false"
});

// How long a socket may take to end: realtime's database fan-out reads every 500 ms where nothing wakes it.
const ENDS_WITHIN_MS = 2_000;

// A wait that fails instead of hanging when the event never comes.
const arrival = (emitter, name, ms = 10_000) => once(emitter, name, { signal: AbortSignal.timeout(ms) });

// The application's profiles, as users-core keeps them: each local account's profile has a numeric id, which realtime
// names its user rooms by.
const PROFILE_IDS = Object.freeze({ usr_ada: "1", usr_bea: "2" });
const appProfiles = Object.freeze({
  async syncIdentityProfile(profile) {
    return { id: PROFILE_IDS[profile.authProviderUserSid] };
  },
  async findByIdentity(profile) {
    return { id: PROFILE_IDS[profile.authProviderUserSid] };
  }
});

/**
 * One server: local sign-in on the shared database, and realtime on its own HTTP server.
 * @param {import("knex").Knex} knex
 */
async function startServer(knex) {
  const { inputs } = await localAuthRuntimeInputs(knex);
  // An application table of the test's own, whose handle opens the application's transactions.
  const { appRecords } = await inputs["runtime.resources"].own("test.app", [defineTableResource({
    name: "appRecords",
    tableName: "test_app_records",
    ownership: "public",
    schema: { note: { type: "string", nullable: true } }
  })]);
  const http = createServer();
  let capabilities = null;
  const probe = defineProvider({
    id: "test.login-ended.probe",
    requires: {
      accounts: "auth.local.accounts",
      authService: "auth.service",
      events: "runtime.events",
      realtime: "runtime.realtime",
      sessions: "auth.local.sessions"
    },
    setup(received) {
      capabilities = received;
      return {};
    }
  });
  const runtime = createCapabilityRuntime({
    inputs: {
      ...inputs,
      "runtime.app-root": process.cwd(),
      "runtime.config": {},
      "runtime.env": ENV,
      "runtime.fastify": { server: http },
      "runtime.logger": silentLogger,
      "auth.profile.projector": appProfiles
    },
    providers: [EventProvider, AuthExtensionsProvider, AuthLocalDatabaseBackendProvider, AuthLocalProvider, RealtimeProvider, probe]
  });
  await runtime.start();
  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  const url = `http://127.0.0.1:${http.address().port}`;
  const clients = [];
  return {
    ...capabilities,
    /** Runs work in the application's own transaction, as a feature's handle opens it. */
    inAppTransaction: (work) => appRecords.withTransaction({}, work),
    /** A browser's socket on this server, signed in with the session's cookies. */
    async connect(session) {
      const cookie = `jskit_local_access_token=${session.access_token}; jskit_local_refresh_token=${session.refresh_token}`;
      const client = connect(url, { transports: ["websocket"], extraHeaders: { Cookie: cookie }, reconnection: false });
      clients.push(client);
      await arrival(client, "connect");
      return client;
    },
    /** Waits until each socket receives a marker sent to every socket, which checks each again first. */
    async marked(...sockets) {
      const markers = sockets.map((client) => arrival(client, "marker"));
      await capabilities.events.publish({ type: "test.marker", realtime: { audience: "all_clients", event: "marker", payload: {} } });
      await Promise.all(markers);
    },
    async stop() {
      for (const client of clients) client.disconnect();
      await runtime.shutdown();
      http.closeAllConnections();
      await new Promise((resolve) => http.close(resolve));
    }
  };
}

/**
 * Resolves with each socket's disconnect reason, or rejects when one is still connected `ms` later.
 * @param {import("socket.io-client").Socket[]} sockets
 */
function disconnectsWithin(ms, ...sockets) {
  return Promise.all(sockets.map(async (client) => (await arrival(client, "disconnect", ms))[0]));
}

/**
 * The cases, on the database `openDatabase` gives: a Knex of the test's own with local sign-in's tables, emptied after
 * the test.
 * @param {(context: import("node:test").TestContext) => Promise<import("knex").Knex>} openDatabase
 * @param {{ skip?: string | false }} [options]
 */
function loginEndedSocketsCases(openDatabase, { skip = false } = {}) {
  async function openServers(t) {
    const knex = await openDatabase(t);
    await realtimeDeliveries.up(knex);
    if (!(await knex.schema.hasTable("test_app_records"))) {
      await knex.schema.createTable("test_app_records", (table) => {
        table.increments("id");
        table.string("note", 40);
      });
    }
    const first = await startServer(knex);
    const second = await startServer(knex);
    // Each test stops its servers itself, in a finally, before the database's own teardown: t.after hooks run in the
    // order they were added, and openDatabase added the database's first. On PostgreSQL each server's realtime holds a
    // pool connection for LISTEN until it stops, so closing the pool first would wait for it for ever.
    const stop = () => Promise.all([first.stop(), second.stop()]);
    for (const id of ["usr_ada", "usr_bea"]) {
      await first.accounts.create({ id, email: `${id}@example.com`, displayName: id, password: await hashPassword(`${id} password value`) });
    }
    const signIn = async (userId) =>
      (await first.authService.login({ email: `${userId}@example.com`, password: `${userId} password value` })).session;
    return { first, second, signIn, stop };
  }

  test("an account closed in the application's transaction on one server ends its sockets on both servers within two seconds", { skip, timeout: TEST_TIMEOUT_MS }, async (t) => {
    const { first, second, signIn, stop } = await openServers(t);
    try {
    const [adaPhone, adaLaptop, bea] = [await signIn("usr_ada"), await signIn("usr_ada"), await signIn("usr_bea")];
    const adaOnSecond = await second.connect(adaPhone);
    const adaAlsoOnSecond = await second.connect(adaLaptop);
    const adaOnFirst = await first.connect(adaLaptop);
    const beaOnSecond = await second.connect(bea);

    // A closing that rolls back ends nothing.
    await assert.rejects(first.inAppTransaction(async (options) => {
      await first.accounts.disable("usr_ada", { message: "This account is closed." }, options);
      await first.sessions.revokeForUser("usr_ada", options);
      throw new Error("Abort the closing");
    }), /Abort the closing/u);
    await second.marked(adaOnSecond, adaAlsoOnSecond, beaOnSecond);

    // Closing Ada's account as an operator's console does: disabled, and every session of hers revoked, in the
    // application's own transaction on the first server.
    const startedAt = Date.now();
    const ended = disconnectsWithin(ENDS_WITHIN_MS, adaOnSecond, adaAlsoOnSecond, adaOnFirst);
    await first.inAppTransaction(async (options) => {
      await first.accounts.disable("usr_ada", { message: "This account is closed." }, options);
      await first.sessions.revokeForUser("usr_ada", options);
    });
    assert.deepEqual(await ended, ["io server disconnect", "io server disconnect", "io server disconnect"]);
    assert.ok(Date.now() - startedAt < ENDS_WITHIN_MS, "Ada's sockets ended at once, not at the 30-second pass");

    await second.marked(beaOnSecond);
    assert.equal(beaOnSecond.connected, true, "Bea, still signed in, stays connected");
    } finally {
      await stop();
    }
  });

  test("signing out everywhere else on one server ends the other sessions' sockets on both servers, and keeps this one's", { skip, timeout: TEST_TIMEOUT_MS }, async (t) => {
    const { first, second, signIn, stop } = await openServers(t);
    try {
    const [phone, laptop] = [await signIn("usr_ada"), await signIn("usr_ada")];
    const phoneOnSecond = await second.connect(phone);
    const laptopOnSecond = await second.connect(laptop);
    const laptopOnFirst = await first.connect(laptop);

    const ended = disconnectsWithin(ENDS_WITHIN_MS, laptopOnSecond, laptopOnFirst);
    const phoneCookies = { jskit_local_access_token: phone.access_token, jskit_local_refresh_token: phone.refresh_token };
    assert.equal((await first.authService.signOutOtherSessions({ cookies: phoneCookies })).revokedSessions, 1);
    assert.deepEqual(await ended, ["io server disconnect", "io server disconnect"]);

    await second.marked(phoneOnSecond);
    assert.equal(phoneOnSecond.connected, true, "the session that signed the others out stays connected");
    } finally {
      await stop();
    }
  });
}

export { loginEndedSocketsCases };
