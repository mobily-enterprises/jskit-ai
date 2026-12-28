import assert from "node:assert/strict";
import test from "node:test";

import { registerRewardedRoutes } from "../src/server/rewardedRoutes.js";

function createReplyDouble() {
  return {
    statusCode: 200,
    payload: null,
    code(value) {
      this.statusCode = value;
      return this;
    },
    send(value) {
      this.payload = value;
      return this;
    }
  };
}

function findRoute(routes, { method, path }) {
  return routes.find((route) => route.method === method && route.path === path) || null;
}

function mountRoutes() {
  const registeredRoutes = [];
  const router = {
    register(method, path, route, handler) {
      registeredRoutes.push({
        ...route,
        method,
        path,
        handler
      });
    }
  };

  registerRewardedRoutes(router);
  return registeredRoutes;
}

function createActionRequest({ input = {}, executeAction }) {
  return {
    input,
    executeAction
  };
}

test("google rewarded workflow routes mount with explicit request and response contracts", () => {
  const routes = mountRoutes();
  const currentRoute = findRoute(routes, {
    method: "GET",
    path: "/api/w/:workspaceSlug/rewarded/current"
  });
  const startRoute = findRoute(routes, {
    method: "POST",
    path: "/api/w/:workspaceSlug/rewarded/start"
  });
  const grantRoute = findRoute(routes, {
    method: "POST",
    path: "/api/w/:workspaceSlug/rewarded/grant"
  });
  const closeRoute = findRoute(routes, {
    method: "POST",
    path: "/api/w/:workspaceSlug/rewarded/close"
  });

  // Each route names its action, so the action's checks run before the route's validation.
  assert.deepEqual([currentRoute?.actionId, startRoute?.actionId, grantRoute?.actionId, closeRoute?.actionId],
    ["rewarded.current.read", "rewarded.start", "rewarded.grant", "rewarded.close"]);

  assert.equal(currentRoute?.auth, "required");
  assert.equal(currentRoute?.visibility, "workspace_user");
  assert.equal(currentRoute?.surface, "app");
  assert.equal(typeof currentRoute?.query?.schema, "object");
  assert.equal(currentRoute?.responses?.[200]?.transportSchema?.properties?.blocked?.["x-json-rest-schema"]?.castType, "boolean");

  assert.equal(startRoute?.auth, "required");
  assert.equal(startRoute?.visibility, "workspace_user");
  assert.equal(typeof startRoute?.body?.schema, "object");
  assert.equal(startRoute?.responses?.[200]?.transportSchema?.properties?.session?.anyOf?.[1]?.type, "null");

  assert.equal(grantRoute?.responses?.[200]?.transportSchema?.properties?.unlocked?.["x-json-rest-schema"]?.castType, "boolean");
  assert.equal(closeRoute?.responses?.[200]?.transportSchema?.properties?.closed?.["x-json-rest-schema"]?.castType, "boolean");
});

test("google rewarded workflow route handlers build action input from request.input and send the action's answer", async () => {
  const routes = mountRoutes();
  const calls = [];
  // Each action answers a marker of its own, so each reply is seen to carry its own action's answer.
  const executeAction = async (payload) => {
    calls.push(payload);
    return { answeredBy: payload.actionId };
  };
  const requests = [
    ["GET", "current", { params: { workspaceSlug: "Alpha" }, query: { gateKey: "progress-logging" } }],
    ["POST", "start", { params: { workspaceSlug: "Alpha" }, body: { gateKey: "progress-logging" } }],
    ["POST", "grant", { params: { workspaceSlug: "Alpha" }, body: { sessionId: "41" } }],
    ["POST", "close", { params: { workspaceSlug: "Alpha" }, body: { sessionId: "41" } }]
  ];
  const replies = [];
  for (const [method, name, input] of requests) {
    const reply = createReplyDouble();
    await findRoute(routes, { method, path: `/api/w/:workspaceSlug/rewarded/${name}` }).handler(createActionRequest({ input, executeAction }), reply);
    replies.push([reply.statusCode, reply.payload]);
  }

  assert.deepEqual(calls, [
    { actionId: "rewarded.current.read", input: { workspaceSlug: "alpha", gateKey: "progress-logging" } },
    { actionId: "rewarded.start", input: { workspaceSlug: "alpha", gateKey: "progress-logging" } },
    { actionId: "rewarded.grant", input: { workspaceSlug: "alpha", sessionId: "41" } },
    { actionId: "rewarded.close", input: { workspaceSlug: "alpha", sessionId: "41" } }
  ]);
  assert.deepEqual(replies, calls.map(({ actionId }) => [200, { answeredBy: actionId }]));
});
