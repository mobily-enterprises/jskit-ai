import assert from "node:assert/strict";
import test from "node:test";
import { ref } from "vue";
import {
  createWorkspaceRealtimeMatcher,
  matchesCurrentWorkspaceEvent
} from "../src/client/support/realtimeWorkspace.js";
import { resolveErrorStatusCode } from "../src/client/support/runtimeNormalization.js";

test("a workspace realtime event matches only its own workspace, and an event with no workspace matches any", () => {
  assert.equal(matchesCurrentWorkspaceEvent({ workspaceSlug: "acme" }, "acme"), true);
  assert.equal(matchesCurrentWorkspaceEvent({ workspaceSlug: " acme " }, "acme "), true);
  assert.equal(matchesCurrentWorkspaceEvent({ workspaceSlug: "harbor" }, "acme"), false);
  assert.equal(matchesCurrentWorkspaceEvent({ workspaceSlug: "harbor" }, ""), false);
  assert.equal(matchesCurrentWorkspaceEvent({}, "acme"), true);
  assert.equal(matchesCurrentWorkspaceEvent(null, "acme"), true);
});

test("the workspace realtime matcher reads the page's current workspace from its ref", () => {
  const workspaceSlug = ref("acme");
  const matches = createWorkspaceRealtimeMatcher(workspaceSlug);

  assert.equal(matches({ payload: { workspaceSlug: "acme" } }), true);
  assert.equal(matches({ payload: { workspaceSlug: "harbor" } }), false);
  assert.equal(matches({ payload: {} }), true);

  workspaceSlug.value = "harbor";
  assert.equal(matches({ payload: { workspaceSlug: "acme" } }), false);
  assert.equal(matches({ payload: { workspaceSlug: "harbor" } }), true);
  assert.equal(createWorkspaceRealtimeMatcher("acme")({ payload: { workspaceSlug: "acme" } }), true);
});

test("an error's status code comes from statusCode, then status, and is 0 when it is not a positive integer", () => {
  assert.equal(resolveErrorStatusCode({ statusCode: 404 }), 404);
  assert.equal(resolveErrorStatusCode({ status: 409 }), 409);
  assert.equal(resolveErrorStatusCode({ statusCode: 403, status: 500 }), 403);
  assert.equal(resolveErrorStatusCode({ status: "422" }), 422);
  assert.equal(resolveErrorStatusCode({ status: 404.5 }), 0);
  assert.equal(resolveErrorStatusCode({ status: Number.NaN }), 0);
  assert.equal(resolveErrorStatusCode({ status: "Not Found" }), 0);
  assert.equal(resolveErrorStatusCode({ status: -1 }), 0);
  assert.equal(resolveErrorStatusCode({}), 0);
  assert.equal(resolveErrorStatusCode(undefined), 0);
});
