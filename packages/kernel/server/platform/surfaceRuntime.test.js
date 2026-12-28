import assert from "node:assert/strict";
import test from "node:test";
import Fastify from "fastify";

import {
  registerSurfaceRequestConstraint,
  resolveRuntimeProfileFromSurface,
  shouldServePathForSurface
} from "./surfaceRuntime.js";
import { toRequestPathname } from "../../shared/surface/paths.js";

function createFakeSurfaceRuntime() {
  return {
    SURFACE_MODE_ALL: "all",
    normalizeSurfaceMode(value) {
      const normalized = String(value || "")
        .trim()
        .toLowerCase();
      if (!normalized || normalized === "all") {
        return "all";
      }
      return ["app", "admin", "console"].includes(normalized) ? normalized : "all";
    },
    resolveSurfaceFromPathname(pathname) {
      const normalized = String(pathname || "").trim();
      if (normalized === "/admin" || normalized.startsWith("/admin/")) {
        return "admin";
      }
      if (normalized === "/console" || normalized.startsWith("/console/")) {
        return "console";
      }
      return "app";
    },
    isSurfaceEnabled(surfaceId) {
      return ["app", "admin"].includes(surfaceId);
    }
  };
}

test("toRequestPathname strips query and survives invalid url", () => {
  assert.equal(toRequestPathname("/admin/users?id=1"), "/admin/users");
  assert.equal(toRequestPathname("///bad path"), "/bad path");
});

test("shouldServePathForSurface allows api and matching enabled surfaces", () => {
  const surfaceRuntime = createFakeSurfaceRuntime();
  assert.equal(
    shouldServePathForSurface({
      surfaceRuntime,
      pathname: "/api/health",
      serverSurface: "admin"
    }),
    true
  );
  assert.equal(
    shouldServePathForSurface({
      surfaceRuntime,
      pathname: "/admin/users",
      serverSurface: "admin"
    }),
    true
  );
  assert.equal(
    shouldServePathForSurface({
      surfaceRuntime,
      pathname: "/console",
      serverSurface: "all"
    }),
    false
  );
});

test("shouldServePathForSurface allows packageMetadata-declared global ui paths", () => {
  const surfaceRuntime = createFakeSurfaceRuntime();
  assert.equal(
    shouldServePathForSurface({
      surfaceRuntime,
      pathname: "/auth/login",
      serverSurface: "admin",
      globalUiPaths: ["/auth/login", "/auth/signout"]
    }),
    true
  );
  assert.equal(
    shouldServePathForSurface({
      surfaceRuntime,
      pathname: "/auth/signout/complete",
      serverSurface: "admin",
      globalUiPaths: ["/auth/login", "/auth/signout"]
    }),
    true
  );
});

test("resolveRuntimeProfileFromSurface maps all mode to default profile", () => {
  const surfaceRuntime = createFakeSurfaceRuntime();
  assert.equal(
    resolveRuntimeProfileFromSurface({
      surfaceRuntime,
      serverSurface: "all",
      defaultProfile: "app"
    }),
    "app"
  );
  assert.equal(
    resolveRuntimeProfileFromSurface({
      surfaceRuntime,
      serverSurface: "admin",
      defaultProfile: "app"
    }),
    "admin"
  );
});

test("resolveRuntimeProfileFromSurface uses runtime default surface when default profile is not configured", () => {
  const surfaceRuntime = {
    SURFACE_MODE_ALL: "all",
    DEFAULT_SURFACE_ID: "home",
    normalizeSurfaceMode(value) {
      const normalized = String(value || "")
        .trim()
        .toLowerCase();
      if (!normalized || normalized === "all") {
        return "all";
      }
      return ["home", "admin"].includes(normalized) ? normalized : "all";
    }
  };

  assert.equal(
    resolveRuntimeProfileFromSurface({
      surfaceRuntime,
      serverSurface: "all",
      defaultProfile: "app"
    }),
    "home"
  );
});

test("resolveRuntimeProfileFromSurface answers no profile in all mode when neither default names a surface", () => {
  // createFakeSurfaceRuntime has no DEFAULT_SURFACE_ID, and "blog" is no surface it knows, so both normalize to all.
  assert.equal(
    resolveRuntimeProfileFromSurface({ surfaceRuntime: createFakeSurfaceRuntime(), serverSurface: "all", defaultProfile: "blog" }),
    ""
  );
  assert.equal(resolveRuntimeProfileFromSurface({ surfaceRuntime: createFakeSurfaceRuntime(), serverSurface: "all" }), "");
});

test("resolveRuntimeProfileFromSurface refuses a surface runtime without normalizeSurfaceMode()", () => {
  for (const surfaceRuntime of [undefined, null, { SURFACE_MODE_ALL: "all" }, { normalizeSurfaceMode: "app" }]) {
    assert.throws(() => resolveRuntimeProfileFromSurface({ surfaceRuntime, serverSurface: "app" }), {
      name: "TypeError",
      message: "resolveRuntimeProfileFromSurface requires surfaceRuntime.normalizeSurfaceMode()."
    });
  }
});

test("registerSurfaceRequestConstraint answers 404 for a path another surface serves, and passes the rest on", async (context) => {
  const fastify = Fastify();
  context.after(() => fastify.close());
  registerSurfaceRequestConstraint({
    fastify,
    surfaceRuntime: createFakeSurfaceRuntime(),
    serverSurface: "admin",
    globalUiPaths: ["/console/help"]
  });
  fastify.get("/*", async (request) => ({ served: request.url }));

  for (const url of ["/admin/users?x=1", "/api/health", "/console/help/topics"]) {
    const response = await fastify.inject({ method: "GET", url });
    assert.equal(response.statusCode, 200, url);
    assert.deepEqual(response.json(), { served: url });
  }

  const refused = await fastify.inject({ method: "GET", url: "/console/x?tab=1" });
  assert.equal(refused.statusCode, 404);
  assert.match(refused.headers["content-type"], /^application\/json/u);
  assert.deepEqual(refused.json(), {
    ok: false,
    error: "Path /console/x is not served by admin surface server.",
    code: "kernel.surface.pathNotServed",
    params: { path: "/console/x", surface: "admin" }
  });
});

test("registerSurfaceRequestConstraint refuses anything but a Fastify instance", () => {
  for (const fastify of [undefined, {}, { route() {} }]) {
    assert.throws(
      () => registerSurfaceRequestConstraint({ fastify, surfaceRuntime: createFakeSurfaceRuntime(), serverSurface: "admin" }),
      { name: "TypeError", message: "registerSurfaceRequestConstraint requires a Fastify instance." }
    );
  }
});
