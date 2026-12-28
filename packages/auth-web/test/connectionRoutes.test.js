import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import Fastify from "fastify";
import { AuthExtensionsProvider } from "@jskit-ai/auth-core/server/providers/AuthExtensionsProvider";
import { AuthFeature } from "@jskit-ai/auth-core/server/providers/AuthFeature";
import { AuthPolicyProvider } from "@jskit-ai/auth-core/server/providers/AuthPolicyProvider";
import { ActionProvider } from "@jskit-ai/kernel/server/actions";
import { HttpProvider } from "@jskit-ai/kernel/server/http";
import { EventProvider } from "@jskit-ai/kernel/server/runtime";
import { silentLogger } from "@jskit-ai/kernel/server/runtime/logger";
import { createCapabilityRuntime } from "@jskit-ai/kernel/shared/capabilities";
import { createLocalFileBackend } from "../../auth-provider-local-core/src/server/lib/index.js";
import { emailChangeService } from "../../auth-provider-local-core/test-support/emailChangeScenario.js";
import { sessionCookies } from "../../auth-provider-local-core/test-support/oauthHarness.js";
import { AuthWebFeature } from "../src/server/AuthWebFeature.js";

const PASSWORD = "correct horse battery staple";

test("a signed-in browser asks for a stream's ticket and a signed link, and each signs its own request in", async (t) => {
  const storeDir = await fs.mkdtemp(path.join(os.tmpdir(), "jskit-auth-web-connection-"));
  t.after(() => fs.rm(storeDir, { recursive: true, force: true }));
  const { service } = emailChangeService(createLocalFileBackend({ storeDir }));
  const app = Fastify();
  const runtime = createCapabilityRuntime({
    inputs: {
      "auth.service": service,
      "runtime.config": {},
      "runtime.env": { APP_ENV: "test" },
      "runtime.fastify": app,
      "runtime.logger": silentLogger
    },
    providers: [EventProvider, ActionProvider, HttpProvider, AuthExtensionsProvider, AuthFeature, AuthPolicyProvider, AuthWebFeature]
  });
  await runtime.start();
  t.after(async () => {
    await runtime.shutdown();
    await app.close();
  });

  const cookies = sessionCookies((await service.register({ email: "ada@example.com", password: PASSWORD })).session);
  const session = await app.inject({ method: "GET", url: "/api/session", cookies });
  for (const cookie of session.cookies) cookies[cookie.name] = cookie.value;
  const headers = { "csrf-token": session.json().csrfToken };
  const post = (url, payload, as = cookies) => app.inject({ method: "POST", url, cookies: as, headers, payload });
  const signedIn = async (url) => (await app.inject({ method: "GET", url })).json().authenticated;

  assert.equal((await post("/api/session/ticket", { purpose: "events" }, {})).statusCode, 403, "a stranger has no CSRF");
  assert.equal((await post("/api/session/ticket", { purpose: "mail" })).json().code, "validation_failed");
  assert.equal((await post("/api/session/link", { path: "//elsewhere.test/x" })).statusCode, 400);
  assert.equal((await post("/api/session/link", { path: "/api/session", ttlSeconds: 7200 })).statusCode, 400);

  const { ticket } = (await post("/api/session/ticket", { purpose: "events" })).json();
  assert.equal(await signedIn(`/api/session?jskit_ticket=${ticket}`), true, "the ticket signs its stream in");
  assert.equal((await app.inject({ method: "GET", url: `/api/session?jskit_ticket=${ticket}` })).statusCode, 401, "once");

  const { url } = (await post("/api/session/link", { path: "/api/session" })).json();
  assert.equal(await signedIn(url), true, "the link signs its own path in, without cookies");
  assert.equal(await signedIn("/api/session"), false);

  // A frame's signed link starts the frame's own session, in cookies a frame inside another site's page keeps.
  const frameLink = (await post("/api/session/link", { path: "/api/session/frame?to=%2Freports%2F7" })).json().url;
  const frame = await app.inject({ method: "GET", url: frameLink });
  assert.equal(frame.statusCode, 303, frame.body);
  assert.equal(frame.headers.location, "/reports/7");
  assert.deepEqual(frame.cookies.map(({ name }) => name).sort(), ["jskit_local_access_token", "jskit_local_refresh_token"]);
  for (const cookie of frame.cookies) {
    assert.deepEqual([cookie.sameSite, cookie.secure, cookie.partitioned], ["None", true, true], cookie.name);
  }
  const frameCookies = Object.fromEntries(frame.cookies.map(({ name, value }) => [name, value]));
  const inFrame = await app.inject({ method: "GET", url: "/api/session", cookies: frameCookies });
  assert.equal(inFrame.json().authenticated, true, "the frame's requests are signed in by its own cookies");

  const byCookies = await app.inject({ method: "GET", url: "/api/session/frame?to=%2Freports%2F7", cookies });
  assert.equal(byCookies.json().code, "auth.frame.linkRequired", "only a signed link starts a frame's session");
  const elsewhere = (await post("/api/session/link", { path: "/api/session/frame?to=%2F%2Fevil.test" })).json().url;
  assert.equal((await app.inject({ method: "GET", url: elsewhere })).statusCode, 400, "a frame goes on to the server's own paths only");
  const backslash = (await post("/api/session/link", { path: "/api/session/frame?to=%2F%5Cevil.test" })).json().url;
  assert.equal((await app.inject({ method: "GET", url: backslash })).statusCode, 400, "a browser reads /\\evil.test as //evil.test");

  // The link signs its query too: where the frame goes on to cannot be changed.
  const another = (await post("/api/session/link", { path: "/api/session/frame?to=%2Freports%2F7" })).json().url;
  const retargeted = await app.inject({ method: "GET", url: another.replace("to=%2Freports%2F7", "to=%2Fsettings") });
  assert.equal(retargeted.statusCode, 401, "a link whose query was changed is not valid");
  assert.equal(retargeted.cookies.length, 0);

  // A frame's link opened as a whole page would sign that browser in as the link's person: only a frame starts one.
  const topLevel = (await post("/api/session/link", { path: "/api/session/frame?to=%2Freports%2F7" })).json().url;
  const asPage = await app.inject({ method: "GET", url: topLevel, headers: { "sec-fetch-dest": "document" } });
  assert.equal(asPage.json().code, "auth.frame.frameOnly");
  assert.equal(asPage.cookies.length, 0);
  const inIframe = (await post("/api/session/link", { path: "/api/session/frame?to=%2Freports%2F7" })).json().url;
  assert.equal((await app.inject({ method: "GET", url: inIframe, headers: { "sec-fetch-dest": "iframe" } })).statusCode, 303);
});

test("POST /api/session/links signs many paths in one request, each as /api/session/link would, at most 100", async (t) => {
  const storeDir = await fs.mkdtemp(path.join(os.tmpdir(), "jskit-auth-web-links-"));
  t.after(() => fs.rm(storeDir, { recursive: true, force: true }));
  const { service } = emailChangeService(createLocalFileBackend({ storeDir }));
  const app = Fastify();
  const runtime = createCapabilityRuntime({
    inputs: { "auth.service": service, "runtime.config": {}, "runtime.env": { APP_ENV: "test" }, "runtime.fastify": app, "runtime.logger": silentLogger },
    providers: [EventProvider, ActionProvider, HttpProvider, AuthExtensionsProvider, AuthFeature, AuthPolicyProvider, AuthWebFeature]
  });
  await runtime.start();
  t.after(async () => {
    await runtime.shutdown();
    await app.close();
  });
  const cookies = sessionCookies((await service.register({ email: "ada@example.com", password: PASSWORD })).session);
  const session = await app.inject({ method: "GET", url: "/api/session", cookies });
  for (const cookie of session.cookies) cookies[cookie.name] = cookie.value;
  const post = (payload, as = cookies) => app.inject({ method: "POST", url: "/api/session/links", cookies: as, headers: { "csrf-token": session.json().csrfToken }, payload });

  const answered = await post({ paths: ["/api/session", "/api/session?x=1", "/api/session"] });
  assert.equal(answered.statusCode, 200);
  const { urls } = answered.json();
  assert.deepEqual(Object.keys(urls), ["/api/session", "/api/session?x=1"], "each path once");
  assert.equal((await app.inject({ method: "GET", url: urls["/api/session"] })).json().authenticated, true, "each link signs its own path in");

  const many = Array.from({ length: 100 }, (_, index) => `/api/files/${index}`);
  assert.equal(Object.keys((await post({ paths: many })).json().urls).length, 100);
  assert.equal((await post({ paths: [...many, "/api/files/100"] })).statusCode, 400, "at most 100");
  assert.equal((await post({ paths: [] })).statusCode, 400);
  assert.equal((await post({ paths: ["/api/ok", "//elsewhere.test/x"] })).statusCode, 400, "each path is checked as one link's");
  assert.equal((await post({ paths: ["/api/session"], ttlSeconds: 7200 })).statusCode, 400);
  assert.equal((await post({ paths: ["/api/session"] }, {})).statusCode, 403, "a stranger has no CSRF");
});
