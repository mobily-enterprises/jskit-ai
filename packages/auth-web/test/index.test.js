import assert from "node:assert/strict";
import test from "node:test";
import path from "node:path";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { AuthController } from "../src/server/controllers/AuthController.js";
import { buildRoutes } from "../src/server/routes/authRoutes.js";
import { authLoginPasswordCommand } from "@jskit-ai/auth-core/shared/commands/authLoginPasswordCommand";

test("the login route validates its body with the shared password login command", () => {
  const routes = buildRoutes(new AuthController({ service: {} }));
  const loginRoute = routes.find((route) => route.method === "POST" && route.path === "/api/login");

  assert.equal(loginRoute.body, authLoginPasswordCommand.operation.body);
});

test("auth reset route remains public and lets provider validate recovery scope", () => {
  const controller = new Proxy({}, {
    get() {
      return () => {};
    }
  });
  const routes = buildRoutes(controller);
  const resetRoute = routes.find((route) => route.method === "POST" && route.path === "/api/password/reset");

  assert.ok(resetRoute);
  assert.equal(resetRoute.auth, "public");
});

test("auth-web does not contain src/server/schema", () => {
  const testFilePath = fileURLToPath(import.meta.url);
  const packageRoot = path.resolve(path.dirname(testFilePath), "..");
  const serverSchemaDirPath = path.join(packageRoot, "src", "server", "schema");
  assert.equal(existsSync(serverSchemaDirPath), false, "src/server/schema must not exist.");
});
