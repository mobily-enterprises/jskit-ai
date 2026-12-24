import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import Fastify from "fastify";
import { AuthExtensionsProvider } from "@jskit-ai/auth-core/server/providers/AuthExtensionsProvider";
import { AuthFeature } from "@jskit-ai/auth-core/server/providers/AuthFeature";
import { AuthPolicyProvider } from "@jskit-ai/auth-core/server/providers/AuthPolicyProvider";
import { AUTH_PATHS } from "@jskit-ai/auth-core/shared/authPaths";
import { ActionProvider } from "@jskit-ai/kernel/server/actions";
import { HttpProvider } from "@jskit-ai/kernel/server/http";
import { EventProvider } from "@jskit-ai/kernel/server/runtime";
import { silentLogger } from "@jskit-ai/kernel/server/runtime/logger";
import { createCapabilityRuntime } from "@jskit-ai/kernel/shared/capabilities";
import { createLocalAuthService, createLocalFileBackend } from "../../auth-provider-local-core/src/server/lib/index.js";
import { localServiceOptions } from "../../auth-provider-local-core/test-support/localService.js";
import { createPassIssuer } from "../../auth-provider-local-core/test-support/passSignInScenario.js";
import { AuthWebFeature } from "../src/server/AuthWebFeature.js";
import packageJson from "../package.json" with { type: "json" };

const packageMetadata = packageJson.jskit;

test("auth-web ships reusable views without mutating application source", () => {
  assert.equal(Object.hasOwn(packageMetadata, "mutations"), false);
  assert.equal(Object.keys(packageJson.exports).some((subpath) => subpath.includes("templates")), false);
});

// The catalog publishes jskit.metadata.server.routes as auth-web's HTTP surface, so it names every route the feature
// registers, with dev login-as and pass sign-in switched on, and nothing it does not.
test("auth-web's published server routes are exactly the routes its feature registers", async (t) => {
  const storeDir = await fs.mkdtemp(path.join(os.tmpdir(), "jskit-auth-web-metadata-"));
  t.after(() => fs.rm(storeDir, { recursive: true, force: true }));
  const env = { APP_ENV: "test", AUTH_DEV_BYPASS_ENABLED: "true", AUTH_DEV_BYPASS_SECRET: "metadata-secret", ...createPassIssuer().env };
  const authService = createLocalAuthService({ ...localServiceOptions({ env }), backend: createLocalFileBackend({ storeDir }) });
  const app = Fastify();
  const authPaths = new Set(Object.values(AUTH_PATHS));
  const registered = [];
  app.addHook("onRoute", ({ method, url }) => {
    for (const each of [method].flat()) {
      if (each !== "HEAD" && authPaths.has(url)) registered.push(`${each} ${url}`);
    }
  });
  const runtime = createCapabilityRuntime({
    inputs: {
      "auth.service": authService,
      "runtime.config": {},
      "runtime.env": env,
      "runtime.fastify": app,
      "runtime.logger": silentLogger
    },
    providers: [EventProvider, ActionProvider, HttpProvider, AuthExtensionsProvider, AuthFeature, AuthPolicyProvider, AuthWebFeature]
  });
  t.after(() => app.close());
  await runtime.start();
  t.after(() => runtime.shutdown());
  await app.ready();

  const published = packageMetadata.metadata.server.routes.map(({ method, path: routePath }) => `${method} ${routePath}`);
  assert.deepEqual([...published].sort(), [...new Set(registered)].sort());
  for (const route of packageMetadata.metadata.server.routes) {
    assert.ok(String(route.summary || "").trim(), `${route.method} ${route.path} has a summary`);
  }
});
