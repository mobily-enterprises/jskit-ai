import assert from "node:assert/strict";
import test from "node:test";
import Fastify from "fastify";
import { createSchema } from "json-rest-schema";
import { resolveRequest } from "@jskit-ai/kernel/server/actions/actionContributorHelpers";
import { createRouter } from "../../kernel/server/http/lib/router.js";
import { registerRoutes as registerFastifyRoutes } from "../../kernel/server/http/lib/routeRegistration.js";
import { registerApiErrorHandler } from "../../kernel/server/http/errorHandling.js";
import { registerAssistantMemoryRoutes } from "../src/server/assistantMemoryRoutes.js";
import { APP_CONFIG, AVA, BEN, CARL, DANA, ELSEWHERE, TEAM, memoryDatabase, memoryServer } from "./support/assistantMemoryFixture.js";

// The memory's HTTP pair, as the dialog uses it: GET reads the workspace's note and PUT saves it whole against the
// revision read. Only the workspace's members reach it, and only on a surface that keeps it.

const PEOPLE = Object.freeze({ [AVA.id]: AVA, [BEN.id]: BEN, [CARL.id]: CARL, [DANA.id]: DANA });
const WORKSPACES = Object.freeze({ [TEAM.slug]: TEAM, [ELSEWHERE.slug]: ELSEWHERE });
const MEMBERS = Object.freeze({ team: ["1", "2"], elsewhere: ["4"] });

/**
 * The memory routes on a listening server, with the signed-in person the request's `x-test-user` header names. Its
 * workspace context contributor resolves the workspace the route names as workspaces-core's does on a surface that
 * lets people outside the workspace in: a member's context carries their membership, anyone else's none.
 * @param {import("node:test").TestContext} t
 */
async function memoryRoutes(t) {
  const server = await memoryServer(t, await memoryDatabase(t));
  server.actions.registerContextContributor({ id: "test.workspace", contribute({ input, context }) {
    const actor = PEOPLE[resolveRequest(context).headers["x-test-user"]];
    const workspace = WORKSPACES[input?.workspaceSlug];
    if (!actor) return {};
    const membership = workspace && MEMBERS[workspace.slug].includes(actor.id) ? { userId: actor.id, roleSid: "member" } : null;
    return { actor, ...(workspace ? { requestMeta: { resolvedWorkspaceContext: { workspace, ...(membership ? { membership } : {}) } } } : {}) };
  } });
  const workspaceScopeSupport = {
    params: { schema: createSchema({ workspaceSlug: { type: "string", required: true, lowercase: true, minLength: 1 } }), mode: "patch" },
    buildInputFromRouteParams: params => ({ workspaceSlug: params.workspaceSlug }),
    resolveWorkspace: context => context.requestMeta.resolvedWorkspaceContext.workspace
  };
  const router = createRouter();
  registerAssistantMemoryRoutes(router, { config: APP_CONFIG, workspaceScopeSupport });
  const app = Fastify();
  registerApiErrorHandler(app);
  registerFastifyRoutes(app, { routes: router.list(), actions: server.actions });
  const origin = await app.listen({ host: "127.0.0.1", port: 0 });
  t.after(() => app.close());

  async function call(method, actor, { workspace = "team", surface = "assistant", body } = {}) {
    const response = await fetch(`${origin}/api/w/${workspace}/assistant/${surface}/memory`, {
      method,
      headers: { "x-jskit-surface": surface, "x-test-user": actor.id, ...(body ? { "content-type": "application/json" } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {})
    });
    return { status: response.status, body: await response.json() };
  }
  return { read: (actor, options) => call("GET", actor, options), save: (actor, body, options) => call("PUT", actor, { ...options, body }) };
}

test("a member reads the note and saves it whole against the revision read; a stale save is refused with 409", async t => {
  const routes = await memoryRoutes(t);
  const empty = await routes.read(AVA);
  assert.equal(empty.status, 200, JSON.stringify(empty.body));
  assert.deepEqual([empty.body.revision, empty.body.text], [0, ""]);

  const saved = await routes.save(AVA, { expectedRevision: 0, text: "Ship on Fridays." });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.deepEqual([saved.body.revision, saved.body.text, saved.body.updatedByName], [1, "Ship on Fridays.", "Ava Moretti"]);
  assert.deepEqual((await routes.read(BEN)).body, saved.body);

  const stale = await routes.save(BEN, { expectedRevision: 0, text: "Ship on Mondays." });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.code, "assistant.memory.stale");
  assert.deepEqual(stale.body.params, { revision: 1 });
  assert.equal((await routes.read(BEN)).body.text, "Ship on Fridays.");
});

test("someone outside the workspace, or a member of another one, is refused, and the note is unchanged", async t => {
  const routes = await memoryRoutes(t);
  await routes.save(AVA, { expectedRevision: 0, text: "Team only." });
  for (const outsider of [CARL, DANA]) {
    const read = await routes.read(outsider);
    assert.equal(read.status, 404, JSON.stringify(read.body));
    assert.equal(read.body.code, "workspaces.workspace.notFound");
    assert.doesNotMatch(JSON.stringify(read.body), /Team only/u);
    const saved = await routes.save(outsider, { expectedRevision: 1, text: "Taken over." });
    assert.equal(saved.status, 404, JSON.stringify(saved.body));
  }
  assert.deepEqual([(await routes.read(AVA)).body.revision, (await routes.read(AVA)).body.text], [1, "Team only."]);
  // Dana's own workspace answers her its own note.
  assert.equal((await routes.read(DANA, { workspace: "elsewhere" })).body.revision, 0);
});

test("a privacy-class surface has no memory route", async t => {
  const routes = await memoryRoutes(t);
  const read = await routes.read(AVA, { surface: "teacher" });
  assert.equal(read.status, 403, JSON.stringify(read.body));
  assert.equal(read.body.code, "ACTION_SURFACE_FORBIDDEN");
});

test("a save without a revision or past 8000 characters is refused as invalid", async t => {
  const routes = await memoryRoutes(t);
  assert.equal((await routes.save(AVA, { text: "No revision." })).status, 400);
  assert.equal((await routes.save(AVA, { expectedRevision: 0, text: "x".repeat(8001) })).status, 400);
  assert.equal((await routes.read(AVA)).body.revision, 0);
});
