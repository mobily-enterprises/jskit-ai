// readable-check: allow no-direct-knex - infrastructure: hands runtime.database to local sign-in's two Knex stores, the identity links (identityStore.js) and the connection tickets (connectionTicketStore.js); its other tables it owns through their handles
import { defineFeature } from "@jskit-ai/kernel/server/features";
import { connectionTicketStore } from "../lib/connectionTicketStore.js";
import { createLocalDbBackend, createLocalDbOwners } from "../lib/dbBackend.js";
import { createIdentityStore } from "../lib/identityStore.js";
import { LOGIN_ENDINGS_SHUTDOWN_WAIT_MS, createLoginEndings } from "../lib/loginEndings.js";
import { LOCAL_AUTH_RESOURCES } from "../lib/localAuthResources.js";

// The ended logins each started backend is still announcing, by the backend its setup gave out, for its shutdown.
const endingsByBackend = new WeakMap();

// Local sign-in's ids are text (generated ids, token hashes, and account emails, which local sign-in trims and lower-cases
// before they get here), so the handles take every id as a string and never as a number.
function textRecordId(value) {
  return value == null ? null : String(value);
}

const AuthLocalDatabaseBackendProvider = defineFeature({
  id: "auth.local.database-backend",
  owns: LOCAL_AUTH_RESOURCES.map((resource) => ({ resource, normalizeId: textRecordId })),
  // Local sign-in writes its own records, timestamps included, before anyone is signed in.
  systemScope: "local sign-in keeps its own accounts, sessions and tokens, which no user owns",
  requires: {
    // Only the identity links, whose composite key no table resource names, and the connection tickets, which a take
    // must delete in one statement that answers how many rows it removed, use the database itself.
    database: "runtime.database"
  },
  optional: {
    // Where a revoked session, or a disabled or deleted account, is announced once committed (auth.logins-ended), so
    // realtime ends its sockets on every server at once.
    events: "runtime.events"
  },
  provides: {
    backend: "auth.local.backend",
    accounts: "auth.local.accounts",
    sessions: "auth.local.sessions",
    recovery: "auth.local.recovery",
    // Connection tickets every server sharing the database finds (auth-core's auth policy takes them).
    connectionTickets: "auth.connection-tickets"
  },
  /**
   * @param {object} dependencies
   * @param {import("../lib/dbBackend.js").LocalAuthHandles} dependencies.resources
   * @param {import("@jskit-ai/database-runtime/server/types").RuntimeDatabase} dependencies.database
   * @param {import("@jskit-ai/kernel/server/types").RuntimeEvents | null} dependencies.events
   * @param {(reason: string) => object} dependencies.systemContext
   */
  setup({ resources, database, events, systemContext }) {
    const identities = createIdentityStore({ database });
    const context = systemContext("local sign-in reads and writes its own records, timestamps included");
    const endings = createLoginEndings(events);
    const owners = createLocalDbOwners({ resources, identities, context, endings });
    const backend = createLocalDbBackend({ resources, identities, context, endings });
    endingsByBackend.set(backend, endings);
    return {
      backend,
      accounts: owners.accounts,
      sessions: owners.sessions,
      recovery: owners.recovery,
      connectionTickets: connectionTicketStore({ database })
    };
  },
  /**
   * Waits a while for the ended logins still being announced: their delivery writes to the database (realtime's
   * realtime_deliveries), which closes after this provider stops, since this provider requires it. A write that asks
   * the closing database's pool for a connection would keep the process alive for the pool's acquire timeout.
   * @param {unknown} _dependencies
   * @param {{ outputs: { backend: object } }} lifecycle
   */
  async shutdown(_dependencies, { outputs }) {
    await endingsByBackend.get(outputs.backend).settled({ timeoutMs: LOGIN_ENDINGS_SHUTDOWN_WAIT_MS });
  }
});

export { AuthLocalDatabaseBackendProvider };
