import assert from "node:assert/strict";
import test from "node:test";
import { NO_SOCIAL_SIGN_IN, createSocialSignIn, signInWithNativeSheet } from "../src/client/native/socialSignIn.js";

function fakeSocialLogin() {
  const calls = [];
  return {
    calls,
    async initialize(settings) {
      calls.push(["initialize", settings]);
    },
    async login({ provider, options }) {
      calls.push(["login", provider, options]);
      return { result: { idToken: `token-for-${options.nonce}`, profile: { givenName: "Ada", familyName: "Lovelace" } } };
    }
  };
}

test("Apple and Google sign in from the phone's sheet with the server's nonce, and the server decides", async () => {
  const plugin = fakeSocialLogin();
  const socialSignIn = createSocialSignIn({ plugin, settings: { apple: {} } });
  const requests = [];
  const request = async (path, options) => {
    requests.push([path, options.body]);
    return path.endsWith("native-nonce") ? { nonce: "n1" } : { ok: true };
  };
  assert.equal(await signInWithNativeSheet({ provider: "apple", socialSignIn, request }), true);
  assert.deepEqual(requests, [
    ["/api/session/app/native-nonce", undefined],
    ["/api/session/app/native-sign-in", { provider: "apple", idToken: "token-for-n1", nonce: "n1", name: "Ada Lovelace" }]
  ]);
  assert.deepEqual(plugin.calls[1], ["login", "apple", { nonce: "n1", scopes: ["name", "email"] }]);

  await signInWithNativeSheet({ provider: "google", socialSignIn, request });
  assert.equal(plugin.calls.filter(([name]) => name === "initialize").length, 1, "the plugin is initialized once");
});

test("other providers, a missing plugin and the web do not sign in from a sheet", async () => {
  const request = async () => assert.fail("no request");
  assert.equal(await signInWithNativeSheet({ provider: "github", socialSignIn: createSocialSignIn({ plugin: fakeSocialLogin(), settings: {} }), request }), false);
  assert.equal(await signInWithNativeSheet({ provider: "apple", socialSignIn: createSocialSignIn({ plugin: null, settings: {} }), request }), false);
  assert.equal(await signInWithNativeSheet({ provider: "apple", socialSignIn: NO_SOCIAL_SIGN_IN, request }), false);
});
