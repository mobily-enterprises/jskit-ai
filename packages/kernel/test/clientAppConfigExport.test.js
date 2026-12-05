import assert from "node:assert/strict";
import test from "node:test";
import { CLIENT_APP_CONFIG_GLOBAL_KEY, getClientAppConfig, resolveMobileConfig, setClientAppConfig } from "@jskit-ai/kernel/client";

test("@jskit-ai/kernel/client sets the app config a client test needs, such as a phone app's server", () => {
  const before = globalThis[CLIENT_APP_CONFIG_GLOBAL_KEY];
  try {
    setClientAppConfig({ mobile: { enabled: true, apiBaseUrl: "https://api.example.com" } });
    assert.equal(getClientAppConfig().mobile.apiBaseUrl, "https://api.example.com");
    assert.equal(resolveMobileConfig().enabled, true);
  } finally {
    globalThis[CLIENT_APP_CONFIG_GLOBAL_KEY] = before;
  }
});
