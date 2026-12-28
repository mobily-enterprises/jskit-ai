import assert from "node:assert/strict";
import test from "node:test";
import { resolveOidcConfig } from "../src/server/lib/config.js";

// Each malformed sign-in setting stops the app with its own sentence.

const ISSUER = "https://accounts.example.test";

function resolve(env) {
  return resolveOidcConfig({ appRoot: "/nonexistent", env: { APP_ENV: "development", AUTH_OIDC_ISSUER: ISSUER, ...env } });
}

test("a registration token and a static client together, or half a static client, are refused", () => {
  assert.throws(() => resolve({ AUTH_OIDC_REGISTRATION_TOKEN: "token", AUTH_OIDC_CLIENT_ID: "app", AUTH_OIDC_CLIENT_SECRET: "secret" }), {
    message: "Set AUTH_OIDC_REGISTRATION_TOKEN or AUTH_OIDC_CLIENT_ID, not both."
  });
  assert.throws(() => resolve({ AUTH_OIDC_CLIENT_SECRET: "secret" }), { message: "AUTH_OIDC_CLIENT_SECRET needs AUTH_OIDC_CLIENT_ID." });
  assert.throws(() => resolve({ AUTH_OIDC_CLIENT_ID: "app" }), { message: "AUTH_OIDC_CLIENT_ID needs AUTH_OIDC_CLIENT_SECRET." });
  assert.throws(() => resolve({ AUTH_OIDC_CLIENT_ID: "app", AUTH_OIDC_CLIENT_SECRET: "   " }), {
    message: "AUTH_OIDC_CLIENT_ID needs AUTH_OIDC_CLIENT_SECRET."
  }, "a secret of spaces is no secret");
});

test("the issuer and the public address must be full https addresses without a query or credentials", () => {
  for (const name of ["AUTH_OIDC_ISSUER", "APP_PUBLIC_URL"]) {
    assert.throws(() => resolve({ [name]: "accounts.example.test" }), {
      message: `${name} must be a full address such as https://accounts.example.com.`
    }, name);
    assert.throws(() => resolve({ [name]: "http://accounts.example.test" }), {
      message: `${name} must use https (plain http is allowed only on this computer).`
    }, name);
    assert.throws(() => resolve({ [name]: "ftp://localhost" }), {
      message: `${name} must use https (plain http is allowed only on this computer).`
    }, name);
    for (const address of ["https://user:pass@accounts.example.test", "https://accounts.example.test/?tenant=1", "https://accounts.example.test/#top"]) {
      assert.throws(() => resolve({ [name]: address }), { message: `${name} must be an address without a query or credentials.` }, address);
    }
  }
  const local = resolve({ AUTH_OIDC_ISSUER: "http://127.0.0.1:4000/", APP_PUBLIC_URL: "http://localhost:5173/app", AUTH_OIDC_SESSION_SECRET: "s".repeat(32) });
  assert.equal(local.issuer, "http://127.0.0.1:4000");
  assert.equal(local.appPublicOrigin, "http://localhost:5173");
});

test("a session secret under 32 characters is refused", () => {
  assert.throws(() => resolve({ AUTH_OIDC_SESSION_SECRET: "s".repeat(31) }), {
    message: "AUTH_OIDC_SESSION_SECRET must be at least 32 characters."
  });
  assert.equal(resolve({ AUTH_OIDC_SESSION_SECRET: ` ${"s".repeat(32)} ` }).sessionSecret, "s".repeat(32));
});
