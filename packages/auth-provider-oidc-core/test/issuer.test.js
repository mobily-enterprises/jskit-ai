import assert from "node:assert/strict";
import test from "node:test";
import { createIssuerClient } from "../src/server/lib/issuer.js";

const ISSUER = "https://accounts.example.test";
const HOUR = 60 * 60 * 1000;

test("the issuer's discovery document is kept for an hour, then read again", async () => {
  let clock = Date.parse("2026-12-01T10:00:00.000Z");
  const discoveries = [];
  async function fetchImpl(url) {
    discoveries.push(String(url));
    return new Response(JSON.stringify({
      issuer: ISSUER,
      authorization_endpoint: `${ISSUER}/auth`,
      token_endpoint: `${ISSUER}/token`,
      jwks_uri: `${ISSUER}/jwks`,
      end_session_endpoint: `${ISSUER}/session/end?read=${discoveries.length}`
    }), { status: 200, headers: { "content-type": "application/json" } });
  }
  const issuer = createIssuerClient({
    config: { issuer: ISSUER, registrationToken: "token", staticClient: null, setupProblem: "" },
    store: {},
    logger: { warn: () => assert.fail("discovery succeeds") },
    fetchImpl,
    now: () => clock
  });

  assert.equal((await issuer.serverMetadata()).end_session_endpoint, `${ISSUER}/session/end?read=1`);
  clock += HOUR - 1;
  assert.equal((await issuer.serverMetadata()).end_session_endpoint, `${ISSUER}/session/end?read=1`);
  assert.equal(discoveries.length, 1, "kept until the hour is up");
  clock += 1;
  assert.equal((await issuer.serverMetadata()).end_session_endpoint, `${ISSUER}/session/end?read=2`);
  assert.deepEqual(discoveries, [`${ISSUER}/.well-known/openid-configuration`, `${ISSUER}/.well-known/openid-configuration`]);
});
