import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { registerApp } from "./support/browser.js";
import { REGISTRATION_TOKEN, startHub } from "./support/hub.js";

let hub;

before(async () => {
  hub = await startHub();
});

after(async () => {
  await hub?.stop();
});

test("12. registration without the token, or with a wrong one, is 401", async () => {
  assert.equal((await registerApp(hub.url, { token: "" })).response.status, 401);
  assert.equal((await registerApp(hub.url, { token: "wrong-token-wrong-token-wrong" })).response.status, 401);
});

test("12. each forbidden metadata field is rejected", async () => {
  for (const field of ["logo_uri", "jwks_uri", "sector_identifier_uri", "request_uris", "software_statement", "client_uri", "policy_uri", "tos_uri"]) {
    const value = field === "request_uris" ? ["https://shop.example.test/r"] : "https://shop.example.test/x";
    const { response, body } = await registerApp(hub.url, { extra: { [field]: value } });
    assert.equal(response.status, 400, field);
    assert.equal(body.error, "invalid_client_metadata", field);
  }
});

test("12. a multi-origin, non-https or cross-origin back-channel registration is rejected", async () => {
  const cases = [
    { redirect_uris: ["https://shop.example.test/cb", "https://other.example.test/cb"] },
    { redirect_uris: ["http://shop.example.test/cb"], post_logout_redirect_uris: ["http://shop.example.test/"], backchannel_logout_uri: "http://shop.example.test/bc" },
    { redirect_uris: ["https://shop.example.test/cb"], post_logout_redirect_uris: ["https://shop.example.test/"], backchannel_logout_uri: "https://evil.example.test/bc" },
    { redirect_uris: ["https://shop.example.test/cb#frag"] },
    { redirect_uris: ["https://user:pw@shop.example.test/cb"] }
  ];
  for (const extra of cases) {
    const { response, body } = await registerApp(hub.url, { origin: "https://shop.example.test", extra });
    assert.equal(response.status, 400, JSON.stringify(extra));
    assert.equal(body.error, "invalid_client_metadata");
  }
});

test("a long name, a different auth method or an implicit flow is rejected", async () => {
  const cases = [
    { client_name: "x".repeat(81) },
    { token_endpoint_auth_method: "none" },
    { response_types: ["code id_token"] }
  ];
  for (const extra of cases) {
    assert.equal((await registerApp(hub.url, { extra })).response.status, 400, JSON.stringify(extra));
  }
});

test("a registered app can read and update itself but cannot move to another address", async () => {
  const { body: client } = await registerApp(hub.url, { origin: "http://localhost:4200", name: "Invoices" });
  const headers = { authorization: `Bearer ${client.registration_access_token}`, "content-type": "application/json" };
  const read = await fetch(client.registration_client_uri, { headers });
  assert.equal(read.status, 200);
  const update = (redirect) => fetch(client.registration_client_uri, {
    method: "PUT",
    headers,
    body: JSON.stringify({
      client_id: client.client_id,
      client_secret: client.client_secret,
      client_name: "Invoices 2",
      redirect_uris: [redirect],
      token_endpoint_auth_method: "client_secret_basic",
      grant_types: ["authorization_code"],
      response_types: ["code"]
    })
  });
  const moved = await update("https://elsewhere.example.test/cb");
  assert.equal(moved.status, 400);
  const renamed = await update("http://localhost:4200/auth/callback");
  assert.equal(renamed.status, 200, await renamed.clone().text());
  const row = await hub.knex("oidc_issuer_clients").where({ client_id: client.client_id }).first();
  assert.equal(row.client_name, "Invoices 2");
});

test("a registration request with a trailing slash or other letter case cannot skip the hub's policy", async () => {
  const REFUSED = { error: "invalid_request", error_description: "Registration requests use the exact /oidc/reg address." };
  const { body: client } = await registerApp(hub.url, { origin: "http://localhost:4250", name: "Payroll" });
  const headers = { authorization: `Bearer ${client.registration_access_token}`, "content-type": "application/json" };
  const moved = {
    client_id: client.client_id,
    client_secret: client.client_secret,
    client_name: "Payroll",
    redirect_uris: ["https://elsewhere.example.test/cb"],
    token_endpoint_auth_method: "client_secret_basic",
    grant_types: ["authorization_code"],
    response_types: ["code"]
  };
  const upperCase = client.registration_client_uri.replace("/oidc/reg/", "/oidc/REG/");
  for (const url of [`${client.registration_client_uri}/`, upperCase]) {
    const response = await fetch(url, { method: "PUT", headers, body: JSON.stringify(moved) });
    assert.equal(response.status, 404, `PUT ${url}`);
    assert.deepEqual(await response.json(), REFUSED, `PUT ${url}`);
  }
  const stored = JSON.parse((await hub.knex("oidc_issuer_models").where({ kind: "Client", id: client.client_id }).first()).payload);
  assert.deepEqual(stored.redirect_uris, ["http://localhost:4250/auth/callback"]);

  for (const url of [`${client.registration_client_uri}/`, upperCase]) {
    const response = await fetch(url, { method: "DELETE", headers });
    assert.equal(response.status, 404, `DELETE ${url}`);
    assert.deepEqual(await response.json(), REFUSED, `DELETE ${url}`);
  }
  assert.ok(await hub.knex("oidc_issuer_clients").where({ client_id: client.client_id }).first(), "the hub's row is kept");

  for (const path of ["/oidc/REG", "/oidc/reg/"]) {
    const registration = { client_name: "Sneaky", redirect_uris: ["https://sneaky.example.test/cb"], logo_uri: "https://sneaky.example.test/logo" };
    const response = await fetch(`${hub.url}${path}`, {
      method: "POST",
      headers: { authorization: `Bearer ${REGISTRATION_TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify(registration)
    });
    assert.equal(response.status, 404, `POST ${path}`);
    assert.deepEqual(await response.json(), REFUSED, `POST ${path}`);
  }
});

test("closing the hub waits for the client row write that follows a sent response", { timeout: 10_000 }, async () => {
  const own = await startHub();
  const { client: database } = own.knex;
  const query = database.query;
  const reached = Promise.withResolvers();
  const release = Promise.withResolvers();
  // Holds the hub's own client row delete, which runs once the 204 has been sent, until the test releases it.
  database.query = async function heldQuery(connection, statement) {
    if (/^delete from [`"]?oidc_issuer_clients\b/iu.test(statement?.sql ?? statement)) {
      reached.resolve();
      await release.promise;
    }
    return query.call(this, connection, statement);
  };
  try {
    const { body: client } = await registerApp(own.url, { origin: "http://localhost:4300", name: "Ledger" });
    const deleted = await fetch(client.registration_client_uri, {
      method: "DELETE",
      headers: { authorization: `Bearer ${client.registration_access_token}` }
    });
    assert.equal(deleted.status, 204);
    await reached.promise;
    let closed = false;
    const closing = own.issuer.close().then(() => { closed = true; });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(closed, false, "close() finished while the client row delete was still running");
    release.resolve();
    await closing;
    assert.equal(await own.knex("oidc_issuer_clients").where({ client_id: client.client_id }).first(), undefined);
  } finally {
    release.resolve();
    database.query = query;
    await own.stop();
  }
});
