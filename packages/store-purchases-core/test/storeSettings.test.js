import assert from "node:assert/strict";
import test from "node:test";
import { readStoreSettings } from "../src/server/storeSettings.js";

const GOOGLE = Object.freeze({
  STORE_GOOGLE_SERVICE_ACCOUNT: JSON.stringify({ client_email: "play@example-app.iam.gserviceaccount.com", private_key: "key" }),
  STORE_GOOGLE_PACKAGE_NAME: "com.example.app",
  STORE_GOOGLE_NOTIFICATION_AUDIENCE: "https://app.example.com/api/store-purchases/google"
});

test("Google's notifications are believed from the Play service account, or the push account the app names", () => {
  assert.equal(readStoreSettings(GOOGLE).google.notificationServiceAccount, "play@example-app.iam.gserviceaccount.com");
  const named = readStoreSettings({ ...GOOGLE, STORE_GOOGLE_NOTIFICATION_SERVICE_ACCOUNT: " push@example-app.iam.gserviceaccount.com " });
  assert.equal(named.google.notificationServiceAccount, "push@example-app.iam.gserviceaccount.com");
  assert.equal(readStoreSettings({}).google, null);
  assert.throws(() => readStoreSettings({ STORE_GOOGLE_PACKAGE_NAME: "com.example.app" }), /STORE_GOOGLE_SERVICE_ACCOUNT/u);
});
