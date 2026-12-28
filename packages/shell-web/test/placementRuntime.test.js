import assert from "node:assert/strict";
import test from "node:test";
import { definePlacement } from "../src/client/placement/validators.js";
import { createWebPlacementRuntime } from "../src/client/placement/runtime.js";
import { silentLogger } from "@jskit-ai/kernel/shared/support/silentLogger";

function createComponentsStub({ tokens = {} } = {}) {
  return {
    has(token) {
      return Object.prototype.hasOwnProperty.call(tokens, token);
    },
    get(token) {
      if (!this.has(token)) {
        throw new Error(`Unknown token: ${String(token)}`);
      }
      return tokens[token];
    }
  };
}

function createPlacementContext() {
  return {
    surfaceConfig: {
      defaultSurfaceId: "app",
      enabledSurfaceIds: ["app", "admin", "console"]
    }
  };
}

function semanticTopologyEntry({
  id = "shell.primary-nav",
  owner = "",
  surfaces = ["*"],
  compact = "shell-layout:primary-menu",
  medium = "shell-layout:primary-menu",
  expanded = "shell-layout:primary-menu",
  compactRenderer = "component.menu",
  mediumRenderer = "component.menu",
  expandedRenderer = "component.menu"
} = {}) {
  const createVariant = (outlet, renderer) => ({
    outlet,
    renderers: renderer ? { link: renderer } : {}
  });
  return {
    id,
    owner,
    surfaces,
    variants: {
      compact: createVariant(compact, compactRenderer),
      medium: createVariant(medium, mediumRenderer),
      expanded: createVariant(expanded, expandedRenderer)
    }
  };
}

test("web placement runtime resolves semantic targets through topology variants", () => {
  const components = createComponentsStub({
    tokens: {
      "component.bottom": () => null,
      "component.menu": () => null
    }
  });

  const runtime = createWebPlacementRuntime({ components, logger: silentLogger });
  runtime.replacePlacementTopology([
    semanticTopologyEntry({
      id: "shell.primary-nav",
      compact: "shell-layout:bottom-nav",
      medium: "shell-layout:primary-menu",
      expanded: "shell-layout:primary-menu",
      compactRenderer: "component.bottom",
      mediumRenderer: "component.menu",
      expandedRenderer: "component.menu"
    })
  ]);
  runtime.replacePlacements([
    definePlacement({
      id: "test.home",
      target: "shell.primary-nav",
      kind: "link",
      surfaces: ["app"],
      order: 10
    })
  ]);
  runtime.setContext(createPlacementContext());

  const compactEntries = runtime.getPlacements({
    surface: "app",
    target: "shell-layout:bottom-nav",
    layoutClass: "compact"
  });
  assert.deepEqual(compactEntries.map((entry) => entry.id), ["test.home"]);
  assert.equal(compactEntries[0].semanticTarget, "shell.primary-nav");
  assert.equal(compactEntries[0].componentToken, "component.bottom");

  const mediumEntries = runtime.getPlacements({
    surface: "app",
    target: "shell-layout:primary-menu",
    layoutClass: "medium"
  });
  assert.deepEqual(mediumEntries.map((entry) => entry.id), ["test.home"]);
  assert.equal(mediumEntries[0].componentToken, "component.menu");
});

test("web placement runtime accepts append-only topology objects", () => {
  const components = createComponentsStub({
    tokens: {
      "component.menu": () => null
    }
  });

  const runtime = createWebPlacementRuntime({ components, logger: silentLogger });
  runtime.replacePlacementTopology({
    placements: [
      semanticTopologyEntry({
        id: "shell.primary-nav",
        compactRenderer: "component.menu",
        mediumRenderer: "component.menu",
        expandedRenderer: "component.menu"
      })
    ]
  });
  runtime.replacePlacements([
    definePlacement({
      id: "test.home",
      target: "shell.primary-nav",
      kind: "link",
      surfaces: ["app"],
      order: 10
    })
  ]);
  runtime.setContext(createPlacementContext());

  const entries = runtime.getPlacements({
    surface: "app",
    target: "shell-layout:primary-menu",
    layoutClass: "expanded"
  });
  assert.deepEqual(entries.map((entry) => entry.id), ["test.home"]);
});

test("web placement runtime filters by surface/host/position, resolves component tokens, and sorts by order", () => {
  const components = createComponentsStub({
    tokens: {
      "component.alerts": () => null,
      "component.profile": () => null,
      "component.menu": () => null
    }
  });

  const runtime = createWebPlacementRuntime({ components, logger: silentLogger });
  runtime.replacePlacements([
    definePlacement({
      id: "test.menu",
      target: "shell-layout:primary-menu",
      surfaces: ["app"],
      order: 30,
      componentToken: "component.menu",
      internal: true
    }),
    definePlacement({
      id: "test.profile",
      target: "shell-layout:top-right",
      surfaces: ["*"],
      order: 20,
      componentToken: "component.profile",
      internal: true
    }),
    definePlacement({
      id: "test.alerts",
      target: "shell-layout:top-right",
      surfaces: ["app"],
      order: 10,
      componentToken: "component.alerts",
      internal: true
    })
  ]);
  runtime.setContext(createPlacementContext());

  const topRight = runtime.getPlacements({ surface: "app", target: "shell-layout:top-right" });
  assert.deepEqual(topRight.map((entry) => entry.id), ["test.alerts", "test.profile"]);
  assert.equal(typeof topRight[0].component, "function");

  const primaryMenu = runtime.getPlacements({ surface: "app", target: "shell-layout:primary-menu" });
  assert.deepEqual(primaryMenu.map((entry) => entry.id), ["test.menu"]);

  const adminTopRight = runtime.getPlacements({ surface: "admin", target: "shell-layout:top-right" });
  assert.deepEqual(adminTopRight.map((entry) => entry.id), ["test.profile"]);
});

test("web placement runtime preserves source order when placements share the same order", () => {
  const components = createComponentsStub({
    tokens: {
      "component.beta": () => null,
      "component.alpha": () => null
    }
  });

  const runtime = createWebPlacementRuntime({ components, logger: silentLogger });
  runtime.replacePlacements([
    definePlacement({
      id: "test.beta",
      target: "home-settings:primary-menu",
      surfaces: ["app"],
      order: 155,
      componentToken: "component.beta",
      internal: true
    }),
    definePlacement({
      id: "test.alpha",
      target: "home-settings:primary-menu",
      surfaces: ["app"],
      order: 155,
      componentToken: "component.alpha",
      internal: true
    })
  ]);
  runtime.setContext(createPlacementContext());

  const menu = runtime.getPlacements({ surface: "app", target: "home-settings:primary-menu" });
  assert.deepEqual(menu.map((entry) => entry.id), ["test.beta", "test.alpha"]);
});

test("web placement runtime applies context contributors and placement when() predicates", () => {
  const components = createComponentsStub({
    tokens: {
      "component.guest": () => null,
      "component.authenticated": () => null
    }
  });

  const runtime = createWebPlacementRuntime({
    components,
    contextContributors: [
      () => ({ auth: { authenticated: true } })
    ],
    logger: silentLogger
  });
  runtime.replacePlacements([
    definePlacement({
      id: "guest.item",
      target: "auth-profile-menu:primary-menu",
      surfaces: ["*"],
      componentToken: "component.guest",
      internal: true,
      when: ({ auth }) => !Boolean(auth?.authenticated)
    }),
    definePlacement({
      id: "auth.item",
      target: "auth-profile-menu:primary-menu",
      surfaces: ["*"],
      componentToken: "component.authenticated",
      internal: true,
      when: ({ auth }) => Boolean(auth?.authenticated)
    })
  ]);

  const menu = runtime.getPlacements({ surface: "app", target: "auth-profile-menu:primary-menu" });
  assert.deepEqual(menu.map((entry) => entry.id), ["auth.item"]);
});

test("web placement runtime uses runtime context and local context overrides contributor values", () => {
  const components = createComponentsStub({
    tokens: {
      "component.allowed": () => null
    }
  });

  const runtime = createWebPlacementRuntime({
    components,
    contextContributors: [
      () => ({ auth: { authenticated: false } })
    ],
    logger: silentLogger
  });
  runtime.replacePlacements([
    definePlacement({
      id: "allowed",
      target: "auth-profile-menu:primary-menu",
      surfaces: ["*"],
      componentToken: "component.allowed",
      internal: true,
      when: ({ auth }) => Boolean(auth?.authenticated)
    })
  ]);

  runtime.setContext({
    auth: {
      authenticated: true
    }
  });
  const fromRuntime = runtime.getPlacements({ surface: "app", target: "auth-profile-menu:primary-menu" });
  assert.deepEqual(fromRuntime.map((entry) => entry.id), ["allowed"]);

  const fromLocalOverride = runtime.getPlacements({
    surface: "app",
    target: "auth-profile-menu:primary-menu",
    context: {
      auth: {
        authenticated: false
      }
    }
  });
  assert.deepEqual(fromLocalOverride.map((entry) => entry.id), []);
});

test("web placement runtime notifies subscribers on placement and context updates", () => {
  const components = createComponentsStub();
  const runtime = createWebPlacementRuntime({ components, logger: silentLogger });
  const events = [];
  const unsubscribe = runtime.subscribe((event) => {
    events.push(event.type);
  });

  runtime.replacePlacements([]);
  runtime.setContext({
    auth: {
      authenticated: true
    }
  });

  unsubscribe();
  runtime.setContext({
    auth: {
      authenticated: false
    }
  });

  assert.deepEqual(events, ["placements.replaced", "context.updated"]);
});

test("web placement runtime keeps the context pending until each source that said it is loading sets it again", () => {
  const runtime = createWebPlacementRuntime({ components: createComponentsStub(), logger: silentLogger });
  const events = [];
  runtime.subscribe((event) => {
    events.push(`${event.type} ${event.source}`);
  });
  assert.equal(runtime.isContextPending(), false);

  runtime.setContext({ permissions: [] }, { source: "session", pending: true });
  runtime.setContext({ plan: null }, { source: "billing", pending: true });
  assert.equal(runtime.isContextPending(), true);

  // Another source's context leaves the wait alone, and so does one of the two that end it.
  runtime.setContext({ surface: "app" }, { source: "surface" });
  runtime.setContext({ plan: "free" }, { source: "billing" });
  assert.equal(runtime.isContextPending(), true);

  runtime.setContext({ permissions: ["builds.read"] }, { source: "session" });
  assert.equal(runtime.isContextPending(), false);
  assert.deepEqual(runtime.getContext(), { permissions: ["builds.read"], plan: "free", surface: "app" });
  assert.deepEqual(events, [
    "context.updated session",
    "context.updated billing",
    "context.updated surface",
    "context.updated billing",
    "context.updated session"
  ]);
});

test("web placement runtime rejects duplicate placement ids", () => {
  const components = createComponentsStub();
  const runtime = createWebPlacementRuntime({ components, logger: silentLogger });

  assert.throws(() => {
    runtime.replacePlacements([
      definePlacement({
        id: "dup.entry",
        target: "shell-layout:top-right",
        surfaces: ["*"],
        componentToken: "component.a",
        internal: true
      }),
      definePlacement({
        id: "dup.entry",
        target: "shell-layout:primary-menu",
        surfaces: ["*"],
        componentToken: "component.b",
        internal: true
      })
    ]);
  }, /Duplicate placement id/);
});

test("web placement runtime skips throwing component tokens and logs resolution errors once", () => {
  const components = {
    has(token) {
      return token === "component.bad" || token === "component.good";
    },
    get(token) {
      if (token === "component.bad") {
        throw new Error("bad component token");
      }
      if (token === "component.good") {
        return () => null;
      }
      throw new Error(`Unknown token: ${String(token)}`);
    }
  };

  const errors = [];
  const runtime = createWebPlacementRuntime({
    components,
    logger: {
      warn() {},
      error(payload, message) {
        errors.push({ payload, message });
      }
    }
  });

  runtime.replacePlacements([
    definePlacement({
      id: "bad",
      target: "shell-layout:top-right",
      surfaces: ["*"],
      componentToken: "component.bad",
      internal: true
    }),
    definePlacement({
      id: "good",
      target: "shell-layout:top-right",
      surfaces: ["*"],
      componentToken: "component.good",
      internal: true
    })
  ]);

  const first = runtime.getPlacements({ surface: "app", target: "shell-layout:top-right" });
  assert.deepEqual(first.map((entry) => entry.id), ["good"]);
  assert.equal(errors.length, 1);

  const second = runtime.getPlacements({ surface: "app", target: "shell-layout:top-right" });
  assert.deepEqual(second.map((entry) => entry.id), ["good"]);
  assert.equal(errors.length, 1);
});

test("web placement runtime clears failed token cache when placements are replaced", () => {
  let shouldThrow = true;
  const components = {
    has(token) {
      return token === "component.toggle";
    },
    get(token) {
      if (token !== "component.toggle") {
        throw new Error(`Unknown token: ${String(token)}`);
      }
      if (shouldThrow) {
        throw new Error("toggle failure");
      }
      return () => null;
    }
  };

  const runtime = createWebPlacementRuntime({
    components,
    logger: {
      warn() {},
      error() {}
    }
  });

  runtime.replacePlacements([
    definePlacement({
      id: "toggle",
      target: "shell-layout:top-right",
      surfaces: ["*"],
      componentToken: "component.toggle",
      internal: true
    })
  ]);

  const initial = runtime.getPlacements({ surface: "app", target: "shell-layout:top-right" });
  assert.equal(initial.length, 0);

  shouldThrow = false;
  const stillSkipped = runtime.getPlacements({ surface: "app", target: "shell-layout:top-right" });
  assert.equal(stillSkipped.length, 0);

  runtime.replacePlacements([
    definePlacement({
      id: "toggle",
      target: "shell-layout:top-right",
      surfaces: ["*"],
      componentToken: "component.toggle",
      internal: true
    })
  ]);

  const recovered = runtime.getPlacements({ surface: "app", target: "shell-layout:top-right" });
  assert.equal(recovered.length, 1);
});

test("web placement runtime follows explicit surface targeting without role indirection", () => {
  const components = createComponentsStub({
    tokens: {
      "component.global": () => null,
      "component.app": () => null,
      "component.admin": () => null
    }
  });
  const runtime = createWebPlacementRuntime({ components, logger: silentLogger });
  runtime.replacePlacements([
    definePlacement({
      id: "global.banner",
      target: "shell-layout:top-right",
      surfaces: ["*"],
      order: 10,
      componentToken: "component.global",
      internal: true
    }),
    definePlacement({
      id: "app.link",
      target: "shell-layout:top-right",
      surfaces: ["app"],
      order: 20,
      componentToken: "component.app",
      internal: true
    }),
    definePlacement({
      id: "admin.link",
      target: "shell-layout:top-right",
      surfaces: ["admin"],
      order: 30,
      componentToken: "component.admin",
      internal: true
    })
  ]);
  runtime.setContext(createPlacementContext());

  const appEntries = runtime.getPlacements({ surface: "app", target: "shell-layout:top-right" });
  assert.deepEqual(appEntries.map((placement) => placement.id), ["global.banner", "app.link"]);

  const adminEntries = runtime.getPlacements({ surface: "admin", target: "shell-layout:top-right" });
  assert.deepEqual(adminEntries.map((placement) => placement.id), ["global.banner", "admin.link"]);
});

test("web placement runtime refuses a semantic placement declared twice for one owner, and keeps the topology it had", () => {
  const components = createComponentsStub({ tokens: { "component.menu": () => null } });
  const runtime = createWebPlacementRuntime({ components, logger: silentLogger });
  runtime.replacePlacementTopology([semanticTopologyEntry({ id: "shell.primary-nav" })]);
  runtime.replacePlacements([
    definePlacement({ id: "test.home", target: "shell.primary-nav", kind: "link", surfaces: ["app"] })
  ]);
  runtime.setContext(createPlacementContext());
  const listed = () => runtime.getPlacements({ surface: "app", target: "shell-layout:primary-menu" }).map((entry) => entry.id);
  assert.deepEqual(listed(), ["test.home"]);

  assert.throws(
    () => runtime.replacePlacementTopology([
      semanticTopologyEntry({ id: "shell.primary-nav", owner: "crm" }),
      semanticTopologyEntry({ id: "shell.primary-nav", owner: "crm", compact: "shell-layout:bottom-nav" })
    ]),
    { message: 'app placement topology contains duplicate semantic placement "shell.primary-nav" for owner "crm".' }
  );
  assert.deepEqual(listed(), ["test.home"], "the topology it had still places the link");

  // One id for two owners is two placements.
  runtime.replacePlacementTopology([
    semanticTopologyEntry({ id: "shell.primary-nav" }),
    semanticTopologyEntry({ id: "shell.primary-nav", owner: "crm" })
  ]);
  assert.deepEqual(listed(), ["test.home"]);
});

test("web placement runtime skips a placement whose when() throws, warns with why, and keeps the others", () => {
  const components = createComponentsStub({ tokens: { "component.a": () => null, "component.b": () => null } });
  const warnings = [];
  const runtime = createWebPlacementRuntime({
    components,
    logger: { ...silentLogger, warn: (payload, message) => warnings.push({ payload, message }) }
  });
  runtime.replacePlacements([
    definePlacement({
      id: "broken.item",
      target: "shell-layout:top-right",
      surfaces: ["*"],
      componentToken: "component.a",
      internal: true,
      when: ({ auth }) => auth.user.roles.includes("admin")
    }),
    definePlacement({
      id: "steady.item",
      target: "shell-layout:top-right",
      surfaces: ["*"],
      componentToken: "component.b",
      internal: true,
      when: () => true
    })
  ]);

  const listed = runtime.getPlacements({ surface: "app", target: "shell-layout:top-right" });
  assert.deepEqual(listed.map((entry) => entry.id), ["steady.item"]);
  assert.deepEqual(warnings, [{
    payload: { placementId: "broken.item", error: "Cannot read properties of undefined (reading 'user')" },
    message: "Placement when() predicate failed; placement was skipped."
  }]);
});
