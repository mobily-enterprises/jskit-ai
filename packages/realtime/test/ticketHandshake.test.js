import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import test from "node:test";
import { io as connect } from "socket.io-client";
import { createCapabilityRuntime, defineProvider } from "@jskit-ai/kernel/shared/capabilities";
import { CLIENT_APP_CONFIG_GLOBAL_KEY, setClientAppConfig } from "../../kernel/client/appConfig.js";
import { RealtimeClientProvider } from "../src/client/RealtimeClientProvider.js";
import { createSocketIoServer, closeSocketIoServer } from "../src/server/runtime.js";
import {
  createAudienceContributors,
  createSocketRequest,
  registerSocketAudienceBootstrap
} from "../src/server/realtimeAudience.js";

const logger = Object.freeze({ debug() {}, info() {}, warn() {}, error() {} });
const arrival = (emitter, name) => once(emitter, name, { signal: AbortSignal.timeout(5_000) });

/**
 * A server whose tickets (as auth-core issues them) carry an app's token, and whose auth service signs in only that
 * token, from the Authorization header of an app's request: never a cookie.
 */
async function ticketServer(t) {
  const httpServer = createServer();
  const io = createSocketIoServer({ httpServer });
  const tickets = new Map();
  const taken = [];
  const authService = {
    realtime: { requireAuthentication: true },
    async authenticateRequest(request) {
      const signedIn = request.authCredentials === "app" && request.headers?.authorization === "Bearer a1";
      return { authenticated: signedIn, actor: signedIn ? { id: "7" } : null };
    }
  };
  registerSocketAudienceBootstrap({
    io,
    logger,
    authService,
    audiences: createAudienceContributors(),
    async takeTicket(ticket, purpose) {
      taken.push([ticket, purpose]);
      const credentials = tickets.get(ticket) || null;
      tickets.delete(ticket);
      return credentials;
    }
  });
  t.after(async () => {
    await closeSocketIoServer(io);
    httpServer.closeAllConnections();
    await new Promise((resolve) => httpServer.close(resolve));
  });
  httpServer.listen(0, "127.0.0.1");
  await once(httpServer, "listening");
  const issue = (ticket) => tickets.set(ticket, { app: true, authorization: "Bearer a1", cookie: "" });
  return { io, issue, taken, url: `http://127.0.0.1:${httpServer.address().port}` };
}

test("the realtime client sends a fresh ticket on every connection, and the socket stays signed in by its credentials", async (t) => {
  const server = await ticketServer(t);
  const previousAppConfig = globalThis[CLIENT_APP_CONFIG_GLOBAL_KEY];
  t.after(() => {
    if (previousAppConfig === undefined) delete globalThis[CLIENT_APP_CONFIG_GLOBAL_KEY];
    else globalThis[CLIENT_APP_CONFIG_GLOBAL_KEY] = previousAppConfig;
  });
  setClientAppConfig({ realtimeClient: { url: server.url, options: {
    autoConnect: false, reconnectionDelay: 50, reconnectionDelayMax: 100, randomizationFactor: 0
  } } });
  let realtime = null;
  const probe = defineProvider({
    id: "test.realtime.ticket.probe",
    requires: { value: "client.realtime" },
    setup({ value }) {
      realtime = value;
      return {};
    }
  });
  const runtime = createCapabilityRuntime({ providers: [RealtimeClientProvider, probe], inputs: {
    "client.components": { register() {} }, "client.env": {}, "client.logger": logger, "client.vue": { provide() {} }
  } });
  await runtime.start();
  t.after(() => runtime.shutdown());

  let asked = 0;
  realtime.setHandshakeAuth(async () => {
    asked += 1;
    server.issue(`t${asked}`);
    return { ticket: `t${asked}` };
  });
  const firstConnection = arrival(server.io, "connection");
  realtime.socket.connect();
  const [first] = await firstConnection;
  assert.equal(first.data.actorId, "7");
  assert.equal(createSocketRequest(first).headers.authorization, "Bearer a1", "later checks read the ticket's token");
  assert.deepEqual(createSocketRequest(first).cookies, {});

  const reconnection = arrival(server.io, "connection");
  first.conn.close();
  const [second] = await reconnection;
  assert.equal(second.data.actorId, "7");
  assert.deepEqual(server.taken, [["t1", "socket"], ["t2", "socket"]], "each connection spent a fresh ticket");
});

test("a spent or unknown ticket is refused at the handshake by its code", async (t) => {
  const server = await ticketServer(t);
  const client = connect(server.url, { path: "/socket.io", transports: ["websocket"], reconnection: false, auth: { ticket: "spent" } });
  t.after(() => client.disconnect());
  const [error] = await arrival(client, "connect_error");
  assert.equal(error.data.code, "TICKET_INVALID");
});
