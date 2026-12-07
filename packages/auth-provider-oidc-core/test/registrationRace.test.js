import assert from "node:assert/strict";
import test from "node:test";
import { createIssuerClient } from "../src/server/lib/issuer.js";
import { startMockIssuer } from "../test-support/mockIssuer.js";
import { APP_ORIGIN, createRelyingParty } from "../test-support/harness.js";

// Two servers of one app, on one database, each meeting the first sign-in at an address: both register a client at
// the issuer, one row is stored, and the other registration must not be left behind at the issuer.

test("two servers registering one address at once leave one client, at the issuer and in the database", async (t) => {
  const issuer = await startMockIssuer();
  const clientIds = [];
  let arrived = 0;
  let releaseRegistrations;
  const bothRegistering = new Promise((resolve) => {
    releaseRegistrations = resolve;
  });
  // Holds each registration until both servers have sent theirs, so each found no stored client first.
  async function racingFetch(url, options) {
    const isRegistration = options?.method === "POST" && new URL(String(url)).pathname === "/reg";
    if (isRegistration) {
      arrived += 1;
      if (arrived === 2) releaseRegistrations();
      await bothRegistering;
    }
    const response = await fetch(url, options);
    if (isRegistration) clientIds.push((await response.clone().json()).client_id);
    return response;
  }
  const rp = await createRelyingParty({ issuer, fetchImpl: racingFetch });
  t.after(async () => {
    await rp.close();
    await issuer.close();
  });
  const otherServer = createIssuerClient({ config: rp.config, store: rp.store, logger: { info() {}, warn() {} }, fetchImpl: racingFetch });

  const [first, second] = await Promise.all([rp.issuerClient.clientFor(APP_ORIGIN), otherServer.clientFor(APP_ORIGIN)]);

  assert.equal(first.clientId, second.clientId, "both servers use the one stored client");
  assert.deepEqual(await rp.issuerClient.audiences(), [first.clientId]);
  assert.equal(clientIds.length, 2, "both servers registered at the issuer");
  const atIssuer = await Promise.all(clientIds.map((clientId) => issuer.provider.Client.find(clientId)));
  assert.deepEqual(atIssuer.filter(Boolean).map((client) => client.clientId), [first.clientId], "the other registration is deleted");
});
