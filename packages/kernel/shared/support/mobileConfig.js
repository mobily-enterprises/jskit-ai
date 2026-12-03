import {
  hasValue,
  normalizeBoolean,
  normalizeLowerText,
  normalizeObject,
  normalizePositiveInteger,
  normalizeText,
  normalizeUniqueTextList
} from "./normalize.js";

const MOBILE_ASSET_MODES = Object.freeze(["bundled", "dev_server"]);
const MOBILE_STRATEGIES = Object.freeze(["capacitor"]);
const DEFAULT_MOBILE_AUTH_CONFIG = Object.freeze({
  callbackPath: "/auth/login",
  customScheme: "",
  appLinkDomains: Object.freeze([])
});
// Capacitor 9's Android template's minSdkVersion and targetSdkVersion; 37 is above Google Play's floor of 36 for new apps
// and updates since 31 August 2026.
const DEFAULT_MOBILE_ANDROID_CONFIG = Object.freeze({
  packageName: "",
  minSdk: 26,
  targetSdk: 37,
  versionCode: 1,
  versionName: "1.0.0"
});

// Capacitor 9's iOS template's deployment target.
const DEFAULT_MOBILE_IOS_CONFIG = Object.freeze({
  bundleId: "",
  appStoreId: "",
  deploymentTarget: "16.0",
  version: "1.0.0",
  build: 1
});

function normalizeMobileStrategy(value = "", { fallback = "" } = {}) {
  const normalized = normalizeLowerText(value);
  return MOBILE_STRATEGIES.includes(normalized) ? normalized : normalizeLowerText(fallback);
}

function normalizeMobileAssetMode(value = "", { fallback = "bundled" } = {}) {
  const normalized = normalizeLowerText(value);
  if (!normalized) {
    return normalizeLowerText(fallback, {
      fallback: "bundled"
    });
  }
  if (!MOBILE_ASSET_MODES.includes(normalized)) {
    throw new TypeError('config.mobile.assetMode must be "bundled" or "dev_server".');
  }
  return normalized;
}

function normalizeMobileCallbackPath(value = "", { fallback = "/auth/login" } = {}) {
  const normalized = normalizeText(value, {
    fallback
  });
  if (!normalized) {
    return "";
  }

  return normalized.startsWith("/") ? normalized : `/${normalized}`;
}

function normalizeMobileConfig(source = {}) {
  const mobile = normalizeObject(source);
  const auth = normalizeObject(mobile.auth);
  const android = normalizeObject(mobile.android);
  const ios = normalizeObject(mobile.ios);

  return Object.freeze({
    enabled: hasValue(mobile.enabled) ? normalizeBoolean(mobile.enabled) : false,
    strategy: normalizeMobileStrategy(mobile.strategy),
    appId: normalizeText(mobile.appId),
    appName: normalizeText(mobile.appName),
    assetMode: normalizeMobileAssetMode(mobile.assetMode),
    devServerUrl: normalizeText(mobile.devServerUrl),
    apiBaseUrl: normalizeText(mobile.apiBaseUrl),
    auth: Object.freeze({
      callbackPath: normalizeMobileCallbackPath(auth.callbackPath, {
        fallback: DEFAULT_MOBILE_AUTH_CONFIG.callbackPath
      }),
      customScheme: normalizeLowerText(auth.customScheme),
      appLinkDomains: Object.freeze([
        ...new Set(
          normalizeUniqueTextList(auth.appLinkDomains, {
            acceptSingle: true
          }).map((entry) => normalizeLowerText(entry))
        )
      ]),
      // Whether reading the app's stored session asks for Face ID, Touch ID or the Android biometric prompt.
      biometricUnlock: hasValue(auth.biometricUnlock) ? normalizeBoolean(auth.biometricUnlock) : false
    }),
    android: Object.freeze({
      packageName: normalizeText(android.packageName),
      minSdk: normalizePositiveInteger(android.minSdk, {
        fallback: DEFAULT_MOBILE_ANDROID_CONFIG.minSdk
      }),
      targetSdk: normalizePositiveInteger(android.targetSdk, {
        fallback: DEFAULT_MOBILE_ANDROID_CONFIG.targetSdk
      }),
      versionCode: normalizePositiveInteger(android.versionCode, {
        fallback: DEFAULT_MOBILE_ANDROID_CONFIG.versionCode
      }),
      versionName: normalizeText(android.versionName, {
        fallback: DEFAULT_MOBILE_ANDROID_CONFIG.versionName
      })
    }),
    ios: Object.freeze({
      bundleId: normalizeText(ios.bundleId),
      // The app's numeric App Store id, which the "please update" screen opens.
      appStoreId: normalizeText(ios.appStoreId),
      deploymentTarget: normalizeText(ios.deploymentTarget, {
        fallback: DEFAULT_MOBILE_IOS_CONFIG.deploymentTarget
      }),
      version: normalizeText(ios.version, {
        fallback: DEFAULT_MOBILE_IOS_CONFIG.version
      }),
      build: normalizePositiveInteger(ios.build, {
        fallback: DEFAULT_MOBILE_IOS_CONFIG.build
      })
    })
  });
}

export { normalizeMobileCallbackPath, normalizeMobileConfig };
