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
  const socialSignIn = createSocialSignIn({ plugin, settings: { apple: {}, google: { webClientId: "web" } } });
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

test("a provider config.mobile.auth.socialLogin has no settings for signs in through the system browser, not the sheet", async () => {
  const plugin = fakeSocialLogin();
  const appleOnly = createSocialSignIn({ plugin, settings: { apple: {} } });
  assert.equal(appleOnly.supports("apple"), true);
  assert.equal(appleOnly.supports("google"), false);
  assert.equal(await signInWithNativeSheet({ provider: "google", socialSignIn: appleOnly, request: async () => assert.fail("no request") }), false);
  assert.deepEqual(plugin.calls, [], "the plugin is not started for it");
  assert.equal(createSocialSignIn({ plugin, settings: undefined }).supports("apple"), false);
});

test("a sheet that fails or is closed says so in the person's words, and a later try starts the plugin afresh", async () => {
  let failInitialize = true;
  let sheetsOpened = 0;
  const plugin = {
    ...fakeSocialLogin(),
    async initialize() {
      if (failInitialize) throw new Error("SocialLogin plugin not configured");
    },
    async login() {
      sheetsOpened += 1;
      throw new Error("The operation couldn't be completed. (com.apple.AuthenticationServices.AuthorizationError error 1001.)");
    }
  };
  const socialSignIn = createSocialSignIn({ plugin, settings: { apple: {} } });
  const request = async () => ({ nonce: "n1" });
  const unfinished = { message: "Signing in with the phone's own sheet didn't finish. Try again, or sign in another way." };
  await assert.rejects(signInWithNativeSheet({ provider: "apple", socialSignIn, request }), unfinished);
  failInitialize = false;
  // The sheet opens this time (its login is reached), though the person closes it.
  await assert.rejects(signInWithNativeSheet({ provider: "apple", socialSignIn, request }), unfinished);
  assert.equal(sheetsOpened, 1);
  await assert.rejects(socialSignIn.authorizationCode("apple"), /error 1001/u, "deletion's own caller decides what a failed code means");
});
