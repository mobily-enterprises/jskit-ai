import assert from "node:assert/strict";
import test from "node:test";
import { computed, ref } from "vue";
import { setClientAppConfig } from "@jskit-ai/kernel/client";
import {
  createWorkspaceScopeSupport,
  readWorkspaceRouteScope
} from "../src/client/support/workspaceScopeSupport.js";

test("readWorkspaceRouteScope extracts workspace slug from the current dynamic surface path", () => {
  const scope = readWorkspaceRouteScope({
    placementContext: ref({
      surfaceConfig: {
        defaultSurfaceId: "app",
        surfacesById: {
          app: {
            id: "app",
            routeBase: "w/[workspaceSlug]",
            requiresWorkspace: true
          },
          admin: {
            id: "admin",
            routeBase: "w/[workspaceSlug]/admin",
            requiresWorkspace: true
          }
        }
      }
    }),
    currentSurfaceId: computed(() => "admin"),
    routePath: computed(() => "/w/acme/admin/settings")
  });

  assert.deepEqual(scope, {
    workspaceSlug: "acme"
  });
});

test("workspace scope support exposes the shared route-scope reader", () => {
  const support = createWorkspaceScopeSupport();

  assert.equal(support.readRouteScope, readWorkspaceRouteScope);
  assert.deepEqual(
    support.readRouteScope({
      placementContext: ref({
        surfaceConfig: {
          defaultSurfaceId: "app",
          surfacesById: {
            app: {
              id: "app",
              routeBase: "w/[workspaceSlug]",
              requiresWorkspace: true
            }
          }
        }
      }),
      currentSurfaceId: computed(() => "app"),
      routePath: computed(() => "/w/harbor")
    }),
    {
      workspaceSlug: "harbor"
    }
  );
});

test("workspace scope support is available only in personal and workspaces tenancy", (t) => {
  t.after(() => setClientAppConfig({}));
  const cases = [
    ["personal", true],
    ["workspaces", true],
    [" Workspaces ", true],
    ["none", false],
    ["teams", false],
    ["", false]
  ];
  for (const [tenancyMode, available] of cases) {
    setClientAppConfig({ tenancyMode });
    assert.equal(createWorkspaceScopeSupport().available, available, `tenancyMode ${JSON.stringify(tenancyMode)}`);
  }
  setClientAppConfig({});
  assert.equal(createWorkspaceScopeSupport().available, false, "no tenancyMode");
});
