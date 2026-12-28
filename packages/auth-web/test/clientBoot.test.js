import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";

// The client entry as an app imports it, each .vue view standing in as a module that names its file, so what it
// exports and which view each route renders is read from the module itself.
const hooks = registerHooks({
  load(url, context, nextLoad) {
    if (!url.endsWith(".vue")) return nextLoad(url, context);
    const name = url.slice(url.lastIndexOf("/") + 1, -".vue".length);
    return { format: "module", shortCircuit: true, source: `export default Object.freeze({ name: ${JSON.stringify(name)} });` };
  }
});
const client = await import("../src/client/index.js");
hooks.deregister();

test("auth-web's client entry exports its views, provider, store and runtime, and no boot hook or useAuth", () => {
  assert.deepEqual(Object.keys(client).sort(), [
    "AuthProfileMenuLinkItem",
    "AuthProfileWidget",
    "AuthWebClientProvider",
    "DefaultEmailChangeView",
    "DefaultLoginView",
    "DefaultResetPasswordView",
    "DefaultSignOutView",
    "completeOAuthCallbackFromCurrentLocation",
    "completeOAuthCallbackFromUrl",
    "completeOAuthPopupSignIn",
    "createPopupOAuthLaunchClient",
    "readOAuthCallbackParamsFromUrl",
    "routeComponents",
    "useAuthGuardRuntime",
    "useAuthOAuthLaunchClient",
    "useAuthStore",
    "useSecondFactorStepUp"
  ]);
  for (const name of Object.keys(client).filter((key) => /^Default|^Auth.*(Widget|Item)$/u.test(key))) {
    assert.equal(client[name].name, name, `${name} is its own view`);
  }
});

test("each auth route renders its Default view", () => {
  assert.ok(Object.isFrozen(client.routeComponents));
  assert.deepEqual(Object.fromEntries(Object.entries(client.routeComponents).map(([route, view]) => [route, view.name])), {
    "auth-login": "DefaultLoginView",
    "auth-signout": "DefaultSignOutView",
    "auth-default-login": "DefaultLoginView",
    "auth-reset-password": "DefaultResetPasswordView",
    "auth-email-change": "DefaultEmailChangeView"
  });
});
