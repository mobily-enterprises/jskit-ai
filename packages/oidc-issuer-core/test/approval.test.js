import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import {
  authorizationUrl,
  confirmLatestEmail,
  createAccount,
  createBrowser,
  createConfirmedAccount,
  interactionUid,
  registerApp,
  signInThroughHub
} from "./support/browser.js";
import { OWNER_EMAIL, startHub } from "./support/hub.js";

const PASSWORD = "correct horse battery staple";
let hub;
let owner;

before(async () => {
  hub = await startHub({ env: { OIDC_HUB_DEV_ORIGIN_PATTERNS: "https://preview-*--acme.example.dev" } });
  owner = createBrowser();
  await createAccount(owner, hub.url, { email: OWNER_EMAIL, password: PASSWORD });
  assert.equal((await confirmLatestEmail(hub, owner)).status, 200);
  await createConfirmedAccount(hub, { email: "ada@example.test", password: PASSWORD });
});

after(async () => {
  await hub?.stop();
});

async function statusOf(clientId) {
  return (await hub.knex("oidc_issuer_clients").where({ client_id: clientId }).first())?.status;
}

test("13. loopback and development-pattern origins are approved automatically", async () => {
  const loopback = await registerApp(hub.url, { origin: "http://localhost:5173" });
  assert.equal(loopback.response.headers.get("x-hub-client-status"), "active-dev");
  assert.equal(await statusOf(loopback.body.client_id), "active-dev");
  const preview = await registerApp(hub.url, { origin: "https://preview-ab12cd34ef56--acme.example.dev" });
  assert.equal(await statusOf(preview.body.client_id), "active-dev");
  const otherTeam = await registerApp(hub.url, { origin: "https://preview-ab12cd34ef56--other.example.dev" });
  assert.equal(await statusOf(otherTeam.body.client_id), "pending");
  const nested = await registerApp(hub.url, { origin: "https://x.preview-a--acme.example.dev" });
  assert.equal(await statusOf(nested.body.client_id), "pending", "* never spans a dot");
});

test("5 and 13. a production address waits on the approval page until the owner approves it", async () => {
  const { body: client } = await registerApp(hub.url, { origin: "https://shop.example.test", name: "Shop" });
  assert.equal(await statusOf(client.client_id), "pending");

  const person = createBrowser();
  await person.api(`${hub.url}/hub/api/sign-in`, { body: { email: "ada@example.test", password: PASSWORD } });
  const { url } = authorizationUrl(hub.url, client);
  const atHub = await person.follow(url, (current) => current.includes("/auth/sign-in?interaction="));
  const uid = interactionUid(atHub.url);
  const details = await (await person.request(`${hub.url}/hub/interaction/${uid}/details`)).json();
  assert.deepEqual(details.app, { name: "Shop", origin: "https://shop.example.test", status: "pending" });
  const refused = await person.api(`${hub.url}/hub/interaction/${uid}/continue`, { body: {} });
  assert.equal(refused.status, 409);
  assert.equal((await refused.json()).message, "This app is waiting for approval by the hub's owner.");

  const notOwner = await person.api(`${hub.url}/hub/api/admin/apps/${client.client_id}/approve`, { body: {} });
  assert.equal(notOwner.status, 403);
  const listed = await (await owner.request(`${hub.url}/hub/api/admin/apps`)).json();
  assert.ok(listed.waiting.some((app) => app.clientId === client.client_id && app.origin === "https://shop.example.test"));
  const approved = await owner.api(`${hub.url}/hub/api/admin/apps/${client.client_id}/approve`, { body: {} });
  assert.equal(approved.status, 200);
  assert.equal(await statusOf(client.client_id), "active");

  const signedIn = await signInThroughHub(createBrowser(), hub.url, client, { email: "ada@example.test", password: PASSWORD });
  assert.ok(signedIn.callbackUrl?.startsWith("https://shop.example.test/auth/callback?code="));
});

test("13. a blocked origin cannot register again; Remove lets it register as new", async () => {
  const { body: client } = await registerApp(hub.url, { origin: "https://spam.example.test" });
  const blocked = await owner.api(`${hub.url}/hub/api/admin/apps/${client.client_id}/block`, { body: {} });
  assert.equal(blocked.status, 200);
  const again = await registerApp(hub.url, { origin: "https://spam.example.test" });
  assert.equal(again.response.status, 403);
  assert.equal(again.body.error, "invalid_redirect_uri");
  assert.equal(again.body.error_description, "This address is blocked by the hub's owner.");
  const { url } = authorizationUrl(hub.url, client);
  assert.equal((await fetch(url, { redirect: "manual" })).status, 400, "the blocked app can no longer start a sign-in");
  await owner.api(`${hub.url}/hub/api/admin/apps/${client.client_id}/remove`, { body: {} });
  assert.equal((await registerApp(hub.url, { origin: "https://spam.example.test" })).response.status, 201);
});

test("a new registration from an approved address is approved too", async () => {
  const { body: client } = await registerApp(hub.url, { origin: "https://shop.example.test", name: "Shop" });
  assert.equal(await statusOf(client.client_id), "active");
});

test("idle development registrations are removed after 30 days", async () => {
  const { body: client } = await registerApp(hub.url, { origin: "http://localhost:6000" });
  await hub.knex("oidc_issuer_clients").where({ client_id: client.client_id }).update({ created_at: new Date(Date.now() - 31 * 86400 * 1000) });
  await hub.issuer.maintain();
  assert.equal(await statusOf(client.client_id), undefined);
});

/** Adds `count` registrations of one status and origin straight to both tables, created `ageDays` ago. */
async function seedClients(prefix, count, { status, origin, ageDays = 0 }) {
  const createdAt = new Date(Date.now() - ageDays * 86400 * 1000);
  const ids = Array.from({ length: count }, (_, index) => `${prefix}_${index}`);
  await hub.knex("oidc_issuer_clients").insert(ids.map((clientId) => ({
    client_id: clientId, origin, client_name: clientId, status, created_at: createdAt
  })));
  await hub.knex("oidc_issuer_models").insert(ids.map((clientId) => ({
    id: clientId, kind: "Client", payload: JSON.stringify({ client_id: clientId })
  })));
  return ids;
}

async function countStatements(run) {
  const statements = [];
  const record = ({ sql }) => statements.push(sql);
  hub.knex.on("query", record);
  try {
    return { result: await run(), statements };
  } finally {
    hub.knex.off("query", record);
  }
}

test("removing 30 idle development registrations takes the same few statements as one", async () => {
  const ids = await seedClients("idle", 30, { status: "active-dev", origin: "http://localhost:6100", ageDays: 31 });
  const { result, statements } = await countStatements(() => hub.issuer.hub.clients.removeIdleDevelopmentClients());
  assert.equal(result, 30);
  assert.ok(statements.length <= 3, statements.join("\n"));
  assert.equal((await hub.knex("oidc_issuer_clients").whereIn("client_id", ids)).length, 0);
  assert.equal((await hub.knex("oidc_issuer_models").where({ kind: "Client" }).whereIn("id", ids)).length, 0);
});

test("blocking an origin with 30 registrations takes the same few statements as one", async () => {
  const ids = await seedClients("spam", 30, { status: "pending", origin: "https://flood.example.test" });
  const { result, statements } = await countStatements(() => hub.issuer.hub.clients.blockOrigin(ids[0]));
  assert.equal(result, true);
  assert.ok(statements.length <= 3, statements.join("\n"));
  assert.equal((await hub.knex("oidc_issuer_clients").whereIn("client_id", ids).where({ status: "blocked" })).length, 30);
  assert.equal((await hub.knex("oidc_issuer_models").where({ kind: "Client" }).whereIn("id", ids)).length, 0);
});

test("an admin action the hub does not have answers 404 unknown_action and changes nothing", async () => {
  const { body: client } = await registerApp(hub.url, { origin: "https://unknown-action.example.test", name: "Unknown" });
  const ada = await hub.knex("oidc_issuer_accounts").where({ email: "ada@example.test" }).first();
  for (const path of [`/hub/api/admin/apps/${client.client_id}/promote`, `/hub/api/admin/people/${ada.id}/delete`]) {
    const response = await owner.api(`${hub.url}${path}`, { body: {} });
    assert.equal(response.status, 404, path);
    assert.deepEqual(await response.json(), {
      error: "unknown_action",
      message: "That action does not exist.",
      messageCode: "accounts.admin.unknownAction",
      messageParams: {}
    }, path);
  }
  assert.equal(await statusOf(client.client_id), "pending");
  assert.equal(Boolean((await hub.knex("oidc_issuer_accounts").where({ id: ada.id }).first()).disabled), false);
});
