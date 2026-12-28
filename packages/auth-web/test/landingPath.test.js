import assert from "node:assert/strict";
import test from "node:test";
import { landingPath } from "../src/client/lib/landingPath.js";

const placement = (routeBase) => ({
  surfaceConfig: {
    defaultSurfaceId: "app",
    enabledSurfaceIds: ["app", "auth"],
    surfacesById: { app: { id: "app", routeBase }, auth: { id: "auth", routeBase: "/auth" } }
  }
});

test("a sign-in without returnTo lands on the app's fallbackReturnTo, else its default surface's root", () => {
  assert.equal(landingPath(placement("/app"), " /welcome "), "/welcome");
  assert.equal(landingPath(placement("/app"), ""), "/app");
  assert.equal(landingPath(null, ""), "/");
});

test("a default surface whose root names a parameter lands on /, as no path fills it", () => {
  assert.equal(landingPath(placement("/w/:workspaceSlug"), ""), "/");
  assert.equal(landingPath(placement("/w/:workspaceSlug"), "/w/acme"), "/w/acme");
});
