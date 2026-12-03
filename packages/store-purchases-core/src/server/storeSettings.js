// Each store is on when all of its settings are set, off when none is; some without the rest stop startup.
const SETTINGS = Object.freeze({
  apple: Object.freeze(["STORE_APPLE_ISSUER_ID", "STORE_APPLE_KEY_ID", "STORE_APPLE_PRIVATE_KEY", "STORE_APPLE_BUNDLE_ID", "STORE_APPLE_APP_ID"]),
  google: Object.freeze(["STORE_GOOGLE_SERVICE_ACCOUNT", "STORE_GOOGLE_PACKAGE_NAME", "STORE_GOOGLE_NOTIFICATION_AUDIENCE"])
});

function valuesOf(env, store) {
  const values = Object.fromEntries(SETTINGS[store].map((name) => [name, String(env[name] ?? "").trim()]));
  const missing = SETTINGS[store].filter((name) => !values[name]);
  if (missing.length === SETTINGS[store].length) return null;
  if (missing.length) throw new Error(`Store purchases through ${store === "apple" ? "the App Store" : "Google Play"} need ${missing.join(" and ")} too, or none of ${SETTINGS[store].join(", ")}.`);
  return values;
}

/** @param {import("@jskit-ai/kernel/server/types").RuntimeEnv} env */
function readStoreSettings(env) {
  const apple = valuesOf(env, "apple");
  const google = valuesOf(env, "google");
  let serviceAccount = null;
  if (google) {
    try {
      serviceAccount = JSON.parse(google.STORE_GOOGLE_SERVICE_ACCOUNT);
    } catch {
      throw new Error("STORE_GOOGLE_SERVICE_ACCOUNT must be the Play service account's JSON key.");
    }
  }
  return Object.freeze({
    apple: apple && Object.freeze({
      issuerId: apple.STORE_APPLE_ISSUER_ID,
      keyId: apple.STORE_APPLE_KEY_ID,
      privateKey: apple.STORE_APPLE_PRIVATE_KEY.replace(/\\n/gu, "\n"),
      bundleId: apple.STORE_APPLE_BUNDLE_ID,
      appAppleId: Number(apple.STORE_APPLE_APP_ID)
    }),
    google: google && Object.freeze({
      serviceAccount,
      packageName: google.STORE_GOOGLE_PACKAGE_NAME,
      notificationAudience: google.STORE_GOOGLE_NOTIFICATION_AUDIENCE,
      // The account the Pub/Sub push subscription authenticates as: the Play service account unless the app names another.
      notificationServiceAccount: String(env.STORE_GOOGLE_NOTIFICATION_SERVICE_ACCOUNT ?? "").trim() || String(serviceAccount.client_email || "")
    })
  });
}

export { readStoreSettings };
