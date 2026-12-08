import { defineFeature } from "@jskit-ai/kernel/server/features";
import { connectionTicketStore } from "../lib/connectionTicketStore.js";
import { createLocalDbBackend, createLocalDbOwners } from "../lib/dbBackend.js";
import { createIdentityStore } from "../lib/identityStore.js";
import { createLoginEndings } from "../lib/loginEndings.js";
import { LOCAL_AUTH_RESOURCES } from "../lib/localAuthResources.js";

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
    return {
      backend: createLocalDbBackend({ resources, identities, context, endings }),
      accounts: owners.accounts,
      sessions: owners.sessions,
      recovery: owners.recovery,
      connectionTickets: connectionTicketStore({ database })
    };
  }
});

export { AuthLocalDatabaseBackendProvider };
