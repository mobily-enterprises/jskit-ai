import { generateKeyPairSync } from "node:crypto";
import { generateVAPIDKeys } from "web-push";

/** Keys made for the test run: a VAPID pair, an APNs .p8 key and a Firebase service account's. */
function testCredentials() {
  const vapid = generateVAPIDKeys();
  const apnsKey = generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey.export({ type: "pkcs8", format: "pem" });
  const fcmKey = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" });
  const serviceAccount = {
    project_id: "example-app",
    client_email: "push@example-app.iam.gserviceaccount.com",
    private_key: fcmKey,
    token_uri: "https://oauth2.googleapis.com/token"
  };
  return { vapid: { ...vapid, subject: "mailto:ops@example.com" }, apnsKey, serviceAccount };
}

/** An answer as fetch gives it. */
function answer(status, body = {}, headers = {}) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
}

export { answer, testCredentials };
