import assert from "node:assert/strict";
import test from "node:test";
import { createBackchannelLogout } from "../src/server/lib/backchannelLogout.js";

// The refusals a back-channel logout answers before it reads the token, with an issuer double that says what the
// issuer publishes. The issuer gets each one's own sentence as its error_description.

const ISSUER = "https://accounts.example.test";

function backchannel({ metadata = { issuer: ISSUER }, audiences = ["app-client"] } = {}) {
  const store = {
    rememberLogoutToken: async () => assert.fail("a refused token is never remembered"),
    revokeIssuerSessions: async () => assert.fail("a refused token ends no session")
  };
  const issuer = { serverMetadata: async () => metadata, audiences: async () => audiences };
  const fetchImpl = async () => assert.fail("no signing keys are fetched");
  return createBackchannelLogout({ config: { issuer: ISSUER }, store, issuer, fetchImpl });
}

test("a back-channel logout is refused when this app has no client at the issuer", async () => {
  await assert.rejects(backchannel({ audiences: [] }).handle("header.payload.signature"), {
    name: "BackchannelLogoutError",
    message: "This app has no client at the issuer."
  });
  await assert.rejects(backchannel().handle("  "), { name: "BackchannelLogoutError", message: "logout_token is required." });
});

test("a back-channel logout is refused, saying so, when the issuer publishes no signing keys", async () => {
  await assert.rejects(backchannel({ metadata: { issuer: ISSUER } }).handle("header.payload.signature"), {
    name: "BackchannelLogoutError",
    message: "The issuer publishes no signing keys."
  });
});
