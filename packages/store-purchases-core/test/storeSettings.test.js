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

const APPLE = Object.freeze({
  STORE_APPLE_ISSUER_ID: "issuer-1",
  STORE_APPLE_KEY_ID: "KEY123",
  STORE_APPLE_PRIVATE_KEY: "-----BEGIN PRIVATE KEY-----\\nline1\\nline2\\n-----END PRIVATE KEY-----",
  STORE_APPLE_BUNDLE_ID: "com.example.app",
  STORE_APPLE_APP_ID: "123456789"
});

test("the App Store is on with all five settings, its private key's \\n read as line breaks", () => {
  assert.deepEqual({ ...readStoreSettings(APPLE).apple }, {
    issuerId: "issuer-1",
    keyId: "KEY123",
    privateKey: "-----BEGIN PRIVATE KEY-----\nline1\nline2\n-----END PRIVATE KEY-----",
    bundleId: "com.example.app",
    appAppleId: 123456789
  });
  assert.equal(readStoreSettings({}).apple, null, "off with none of them");
});

test("some App Store settings without the rest stop startup, naming the missing ones", () => {
  const { STORE_APPLE_KEY_ID: _keyId, STORE_APPLE_APP_ID: _appId, ...partial } = APPLE;
  assert.throws(() => readStoreSettings({ ...partial, STORE_APPLE_APP_ID: "  " }), {
    message: "Store purchases through the App Store need STORE_APPLE_KEY_ID and STORE_APPLE_APP_ID too, or none of " +
      "STORE_APPLE_ISSUER_ID, STORE_APPLE_KEY_ID, STORE_APPLE_PRIVATE_KEY, STORE_APPLE_BUNDLE_ID, STORE_APPLE_APP_ID."
  });
  assert.throws(() => readStoreSettings({ STORE_GOOGLE_PACKAGE_NAME: "com.example.app" }), {
    message: "Store purchases through Google Play need STORE_GOOGLE_SERVICE_ACCOUNT and STORE_GOOGLE_NOTIFICATION_AUDIENCE too, " +
      "or none of STORE_GOOGLE_SERVICE_ACCOUNT, STORE_GOOGLE_PACKAGE_NAME, STORE_GOOGLE_NOTIFICATION_AUDIENCE."
  });
});

test("a Play service account that is not JSON stops startup", () => {
  assert.throws(() => readStoreSettings({ ...GOOGLE, STORE_GOOGLE_SERVICE_ACCOUNT: "play@example-app.iam.gserviceaccount.com" }), {
    message: "STORE_GOOGLE_SERVICE_ACCOUNT must be the Play service account's JSON key."
  });
});
