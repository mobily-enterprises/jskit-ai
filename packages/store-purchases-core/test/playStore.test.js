import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import test from "node:test";
import { createPlayStore } from "../src/server/google/playStore.js";

const PACKAGE_NAME = "com.example.app";
const TOKEN_URI = "https://oauth2.googleapis.com/token";
// Made once for the file: a 2048-bit key is most of a store's setup.
const PRIVATE_KEY = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" });
const PURCHASE = { orderId: "GPA.1", purchaseState: 0, purchaseTimeMillis: String(Date.parse("2026-12-03T10:00:00Z")), purchaseType: 0 };

const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** A Play store over a fetch stub: `answer(url)` answers each request, and `requests` keeps every URL asked. */
function playStore({ answer, clock = { at: Date.parse("2026-12-03T12:00:00Z") } }) {
  const requests = [];
  const store = createPlayStore({
    settings: {
      serviceAccount: { client_email: "play@example-app.iam.gserviceaccount.com", private_key: PRIVATE_KEY, token_uri: TOKEN_URI },
      packageName: PACKAGE_NAME,
      notificationAudience: "https://app.example.com/api/store-purchases/google",
      notificationServiceAccount: "play@example-app.iam.gserviceaccount.com"
    },
    now: () => clock.at,
    verifyPushToken: async () => ({ email: "play@example-app.iam.gserviceaccount.com", email_verified: true }),
    fetchImpl: async (url, init = {}) => {
      requests.push({ url, authorization: init.headers?.authorization || "" });
      return answer(url);
    }
  });
  return { store, requests, clock };
}

test("the Play access token is asked for once, reused while it lasts, and asked again a minute before it expires", async () => {
  let issued = 0;
  const { store, requests, clock } = playStore({
    answer: (url) => (url === TOKEN_URI ? json(200, { access_token: `play-token-${++issued}`, expires_in: 3600 }) : json(200, PURCHASE))
  });
  await store.readProductPurchase("credits_100", "t1");
  await store.readProductPurchase("credits_100", "t2");
  clock.at += 3600 * 1000 - 60_001;
  await store.readProductPurchase("credits_100", "t3");
  clock.at += 1;
  await store.readProductPurchase("credits_100", "t4");
  assert.equal(requests.filter(({ url }) => url === TOKEN_URI).length, 2);
  assert.deepEqual(requests.filter(({ url }) => url !== TOKEN_URI).map(({ authorization }) => authorization),
    ["Bearer play-token-1", "Bearer play-token-1", "Bearer play-token-1", "Bearer play-token-2"]);
});

test("a refused token request and a Play API error each fail with a sentence naming them", async () => {
  const refused = playStore({ answer: () => json(401, { error: "invalid_grant" }) });
  await assert.rejects(refused.store.readProductPurchase("credits_100", "t1"), {
    message: "Google refused the Play service account's token request (401)."
  });
  const failing = playStore({ answer: (url) => (url === TOKEN_URI ? json(200, { access_token: "play-token" }) : json(500, { error: {} })) });
  await assert.rejects(failing.store.readProductPurchase("credits_100", "secret-token"), {
    message: "The Play Developer API answered 500 for GET /purchases/products/credits_100."
  }, "the purchase token is left out of the message");
  await assert.rejects(failing.store.acknowledge({ productId: "credits_100", purchaseToken: "secret-token", kind: "consumable" }), {
    message: "The Play Developer API answered 500 for POST /purchases/products/credits_100."
  });
});

test("a verified notification for another app's package is answered null", async () => {
  const { store } = playStore({ answer: () => json(500, {}) });
  const push = (packageName) => ({ message: { messageId: "m1", data: Buffer.from(JSON.stringify({ version: "1.0", packageName })).toString("base64") } });
  assert.equal(await store.readNotification("Bearer token", push("com.example.other")), null);
  assert.deepEqual({ ...(await store.readNotification("Bearer token", push(PACKAGE_NAME))) }, { id: "m1", message: { version: "1.0", packageName: PACKAGE_NAME } });
});
