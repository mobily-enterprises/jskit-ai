import assert from "node:assert/strict";
import test from "node:test";
import { AuthController } from "../src/server/controllers/AuthController.js";

test("a provider sign-in's start hands the auth service the invitation it starts from, only when there is one", async () => {
  const started = [];
  const controller = new AuthController({
    service: {
      async oauthStart(_request, input) {
        started.push(input);
        return { url: "https://provider.test/authorize" };
      },
      writeOAuthStartCookies() {}
    }
  });
  const reply = { location: "", redirect(url) { this.location = url; } };

  await controller.oauthStart({ params: { provider: "google" }, query: { returnTo: "/invite/tok", invitationToken: "inv-1" } }, reply);
  await controller.oauthStart({ params: { provider: "google" }, query: { returnTo: "/home" } }, reply);

  assert.deepEqual(started, [
    { provider: "google", returnTo: "/invite/tok", invitationToken: "inv-1" },
    { provider: "google", returnTo: "/home" }
  ]);
  assert.equal(reply.location, "https://provider.test/authorize");
});

test("an app's provider sign-in starts in JSON: the provider's address and the attempt key the app keeps, no cookie", async () => {
  let cookies = 0;
  const controller = new AuthController({
    service: {
      async oauthStart() {
        return { provider: "google", returnTo: "/home", url: "https://provider.test/authorize", attempt: "key-1" };
      },
      writeOAuthStartCookies() {
        cookies += 1;
      }
    }
  });
  const reply = {
    statusCode: 0,
    payload: null,
    redirect() {
      assert.fail("an app is never redirected");
    },
    code(value) {
      this.statusCode = value;
      return this;
    },
    send(value) {
      this.payload = value;
    }
  };
  await controller.oauthStart({ params: { provider: "google" }, query: {}, authCredentials: "app" }, reply);
  assert.equal(reply.statusCode, 200);
  assert.deepEqual(reply.payload, { provider: "google", returnTo: "/home", url: "https://provider.test/authorize", attempt: "key-1" });
  assert.equal(cookies, 0);

  const refusing = new AuthController({
    service: {
      async oauthStart() {
        const { AppError } = await import("@jskit-ai/kernel/server/runtime/errors");
        throw new AppError(400, "This sign-in provider is not available.", { code: "auth.local.oauth.providerInvalid" });
      }
    }
  });
  await assert.rejects(refusing.oauthStart({ params: { provider: "nope" }, query: {}, authCredentials: "app" }, reply), { status: 400 },
    "an app's refused start is a JSON error, not a redirect to the login page");
});

test("a provider sign-in's start hands the auth service the first account's setup code, only when there is one", async () => {
  const started = [];
  const controller = new AuthController({
    service: {
      async oauthStart(_request, input) {
        started.push(input);
        return { url: "https://provider.test/authorize" };
      },
      writeOAuthStartCookies() {}
    }
  });
  const reply = { location: "", redirect(url) { this.location = url; } };
  await controller.oauthStart({ params: { provider: "google" }, query: { returnTo: "/home", setupCode: "ABCD-EFGH" } }, reply);
  await controller.oauthStart({ params: { provider: "google" }, query: { returnTo: "/home" } }, reply);
  assert.deepEqual(started, [
    { provider: "google", returnTo: "/home", setupCode: "ABCD-EFGH" },
    { provider: "google", returnTo: "/home" }
  ]);
});
