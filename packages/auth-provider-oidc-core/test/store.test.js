import assert from "node:assert/strict";
import test from "node:test";
import { createRelyingParty } from "../test-support/harness.js";

const ISSUER = Object.freeze({ issuer: "https://accounts.example.test", registrationToken: "test-registration-token" });

test("remembering a logout token id first deletes the ids whose tokens have expired", async (t) => {
  let clock = Date.parse("2026-12-01T10:00:00.000Z");
  const rp = await createRelyingParty({ issuer: ISSUER, now: () => clock });
  t.after(() => rp.close());
  const remembered = () => rp.knex("auth_oidc_logout_tokens").orderBy("jti").pluck("jti");

  assert.equal(await rp.store.rememberLogoutToken(ISSUER.issuer, "jti-old", new Date(clock + 1000)), true);
  assert.equal(await rp.store.rememberLogoutToken(ISSUER.issuer, "jti-old", new Date(clock + 1000)), false, "a replay");
  assert.equal(await rp.store.rememberLogoutToken(ISSUER.issuer, "jti-new", new Date(clock + 60_000)), true);
  assert.deepEqual(await remembered(), ["jti-new", "jti-old"]);

  clock += 1000;
  assert.equal(await rp.store.rememberLogoutToken(ISSUER.issuer, "jti-later", new Date(clock + 60_000)), true);
  assert.deepEqual(await remembered(), ["jti-later", "jti-new"], "jti-old expired exactly now and is gone");
});
