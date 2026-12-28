import assert from "node:assert/strict";
import test from "node:test";
import { resolveMobileConfig } from "@jskit-ai/kernel/client";
import { normalizeIncomingAppUrl, registerMobileLaunchRouting } from "../src/client/runtime/mobileLaunchRouting.js";

function mobile(config) {
  return resolveMobileConfig({ mobile: config });
}

// What the mobile runtime always passes, for tests that exercise only one of these.
const LAUNCH_ROUTING_DOUBLES = Object.freeze({
  getInitialLaunchUrl: async () => "",
  subscribeToLaunchUrls: () => () => {},
  resolveTargetPath: ({ normalizedTargetPath }) => normalizedTargetPath
});

test("normalizeIncomingAppUrl normalizes custom-scheme auth callback routes into router paths", () => {
  const normalized = normalizeIncomingAppUrl("convict://auth/login?code=abc&oauthProvider=google", mobile({
    enabled: true,
    auth: {
      customScheme: "convict"
    }
  }));

  assert.equal(normalized, "/auth/login?code=abc&oauthProvider=google");
});

test("normalizeIncomingAppUrl normalizes custom-scheme workspace routes", () => {
  const normalized = normalizeIncomingAppUrl("convict://w/acme/workouts/2026-05-07?tab=today", mobile({
    enabled: true,
    auth: {
      customScheme: "convict"
    }
  }));

  assert.equal(normalized, "/w/acme/workouts/2026-05-07?tab=today");
});

test("normalizeIncomingAppUrl normalizes allowed HTTPS app links", () => {
  const normalized = normalizeIncomingAppUrl("https://app.example.com/auth/login?code=abc", mobile({
    enabled: true,
    auth: {
      appLinkDomains: ["app.example.com"]
    }
  }));

  assert.equal(normalized, "/auth/login?code=abc");
});

test("normalizeIncomingAppUrl accepts same-origin HTTP URLs when explicitly allowed", () => {
  const normalized = normalizeIncomingAppUrl(
    "http://192.168.1.10:5173/w/acme",
    mobile({
      enabled: true
    }),
    {
      allowedHttpOrigins: ["http://192.168.1.10:5173"]
    }
  );

  assert.equal(normalized, "/w/acme");
});

test("normalizeIncomingAppUrl rejects unowned schemes and domains", () => {
  assert.equal(
    normalizeIncomingAppUrl("otherapp://auth/login?code=abc", mobile({
      enabled: true,
      auth: {
        customScheme: "convict"
      }
    })),
    ""
  );

  assert.equal(
    normalizeIncomingAppUrl("https://evil.example.com/auth/login?code=abc", mobile({
      enabled: true,
      auth: {
        appLinkDomains: ["app.example.com"]
      }
    })),
    ""
  );
});

test("registerMobileLaunchRouting initializes and applies the initial launch URL", async () => {
  const replaceCalls = [];
  const runtime = registerMobileLaunchRouting({
    ...LAUNCH_ROUTING_DOUBLES,
    router: {
      currentRoute: {
        value: {
          fullPath: "/home"
        }
      },
      async replace(target) {
        replaceCalls.push(target);
      }
    },
    mobileConfig: {
      enabled: true,
      auth: {
        customScheme: "convict"
      }
    },
    getInitialLaunchUrl: async () => "convict://auth/login?code=abc"
  });

  const targetPath = await runtime.initialize();

  assert.equal(targetPath, "/auth/login?code=abc");
  assert.deepEqual(replaceCalls, ["/auth/login?code=abc"]);
});

test("registerMobileLaunchRouting subscribes to later launch URLs and routes them", async () => {
  const replaceCalls = [];
  let routed;
  const replaced = new Promise((resolve) => { routed = resolve; });
  let listener = null;
  const runtime = registerMobileLaunchRouting({
    ...LAUNCH_ROUTING_DOUBLES,
    router: {
      currentRoute: {
        value: {
          fullPath: "/home"
        }
      },
      async replace(target) {
        replaceCalls.push(target);
        routed();
      }
    },
    mobileConfig: {
      enabled: true,
      auth: {
        customScheme: "convict"
      }
    },
    subscribeToLaunchUrls(handler) {
      listener = handler;
      return () => {
        listener = null;
      };
    }
  });

  assert.equal(typeof listener, "function");
  listener("convict://w/acme");
  await replaced;
  assert.deepEqual(replaceCalls, ["/w/acme"]);

  runtime.dispose();
  assert.equal(listener, null);
});

test("registerMobileLaunchRouting lets a resolver override the final route target", async () => {
  const replaceCalls = [];
  const runtime = registerMobileLaunchRouting({
    ...LAUNCH_ROUTING_DOUBLES,
    router: {
      currentRoute: {
        value: {
          fullPath: "/home"
        }
      },
      async replace(target) {
        replaceCalls.push(target);
      }
    },
    mobileConfig: {
      enabled: true,
      auth: {
        customScheme: "convict"
      }
    },
    getInitialLaunchUrl: async () => "convict://auth/login?code=abc",
    resolveTargetPath({ originalUrl, normalizedTargetPath, reason }) {
      assert.equal(originalUrl, "convict://auth/login?code=abc");
      assert.equal(normalizedTargetPath, "/auth/login?code=abc");
      assert.equal(reason, "initial-launch");
      return "/w/acme";
    }
  });

  const targetPath = await runtime.initialize();

  assert.equal(targetPath, "/w/acme");
  assert.deepEqual(replaceCalls, ["/w/acme"]);
});

test("registerMobileLaunchRouting forwards unknown deep-link paths to the normal router", async () => {
  const replaceCalls = [];
  const runtime = registerMobileLaunchRouting({
    ...LAUNCH_ROUTING_DOUBLES,
    router: {
      currentRoute: {
        value: {
          fullPath: "/home"
        }
      },
      async replace(target) {
        replaceCalls.push(target);
      }
    },
    mobileConfig: {
      enabled: true,
      auth: {
        customScheme: "convict"
      }
    },
    getInitialLaunchUrl: async () => "convict://w/acme/does-not-exist"
  });

  const targetPath = await runtime.initialize();

  assert.equal(targetPath, "/w/acme/does-not-exist");
  assert.deepEqual(replaceCalls, ["/w/acme/does-not-exist"]);
});

test("registerMobileLaunchRouting no-ops when mobile config is disabled", async () => {
  const replaceCalls = [];
  const runtime = registerMobileLaunchRouting({
    ...LAUNCH_ROUTING_DOUBLES,
    router: {
      currentRoute: {
        value: {
          fullPath: "/home"
        }
      },
      async replace(target) {
        replaceCalls.push(target);
      }
    },
    mobileConfig: {
      enabled: false,
      auth: {
        customScheme: "convict"
      }
    },
    getInitialLaunchUrl: async () => "convict://auth/login?code=abc",
    subscribeToLaunchUrls() {
      throw new Error("subscribeToLaunchUrls should not be called when mobile is disabled");
    }
  });

  const targetPath = await runtime.initialize();
  assert.equal(targetPath, "");
  assert.deepEqual(replaceCalls, []);
});

test("normalizeIncomingAppUrl compares allowed origins by their normalised HTTP origin", () => {
  const config = mobile({ enabled: true, auth: { appLinkDomains: ["App.Example.com"] } });

  assert.equal(normalizeIncomingAppUrl("HTTPS://APP.example.com:443/w/acme?x=1", config), "/w/acme?x=1");
  assert.equal(
    normalizeIncomingAppUrl("http://Localhost:5173/w/acme", config, { allowedHttpOrigins: ["http://localhost:5173/ignored"] }),
    "/w/acme"
  );
  assert.equal(normalizeIncomingAppUrl("ftp://app.example.com/w/acme", config), "");
});

test("registerMobileLaunchRouting opens a web link to a page the app lacks in the browser, and routes a known one", async () => {
  const replaceCalls = [];
  const opened = [];
  const runtime = registerMobileLaunchRouting({
    ...LAUNCH_ROUTING_DOUBLES,
    router: { currentRoute: { value: { fullPath: "/home" } }, async replace(target) { replaceCalls.push(target); } },
    mobileConfig: { enabled: true, auth: { customScheme: "convict", appLinkDomains: ["app.example.com"] } },
    isKnownPath: (path) => path.startsWith("/w/"),
    openInBrowser: async (url) => opened.push(url)
  });
  assert.equal(await runtime.applyIncomingUrl("https://app.example.com/pricing?plan=pro", "launch-event"), "");
  assert.deepEqual(opened, ["https://app.example.com/pricing?plan=pro"]);
  assert.equal(await runtime.applyIncomingUrl("https://app.example.com/w/acme", "launch-event"), "/w/acme");
  assert.equal(await runtime.applyIncomingUrl("convict://pricing", "launch-event"), "/pricing", "the app's own scheme goes to its router");
  assert.deepEqual(replaceCalls, ["/w/acme", "/pricing"]);
});
