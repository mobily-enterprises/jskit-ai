import test from "node:test";
import assert from "node:assert/strict";
import { normalizeMobileCallbackPath, normalizeMobileConfig } from "./mobileConfig.js";

test("normalizeMobileCallbackPath normalizes auth callback paths", () => {
  assert.equal(normalizeMobileCallbackPath("auth/login"), "/auth/login");
  assert.equal(normalizeMobileCallbackPath("/auth/login"), "/auth/login");
  assert.equal(
    normalizeMobileCallbackPath("", {
      fallback: "/login/callback"
    }),
    "/login/callback"
  );
});

test("normalizeMobileConfig normalizes the mobile config contract", () => {
  const mobileConfig = normalizeMobileConfig({
    enabled: true,
    strategy: " Capacitor ",
    appId: "com.example.convict",
    appName: "Convict",
    assetMode: " dev_server ",
    devServerUrl: " http://192.168.1.10:5173 ",
    apiBaseUrl: " https://api.example.com ",
    auth: {
      callbackPath: "auth/login",
      customScheme: " Convict ",
      appLinkDomains: ["App.Example.com", " app.example.com "],
      biometricUnlock: "true"
    },
    android: {
      packageName: "com.example.convict",
      minSdk: "28",
      targetSdk: "36",
      versionCode: "4",
      versionName: "2.0.0"
    },
    ios: {
      bundleId: " com.example.convict ",
      appStoreId: " 1234567890 ",
      deploymentTarget: " 17.2 ",
      version: "2.0.0",
      build: "7"
    }
  });

  assert.deepEqual(mobileConfig, {
    enabled: true,
    strategy: "capacitor",
    appId: "com.example.convict",
    appName: "Convict",
    assetMode: "dev_server",
    devServerUrl: "http://192.168.1.10:5173",
    apiBaseUrl: "https://api.example.com",
    auth: {
      callbackPath: "/auth/login",
      customScheme: "convict",
      appLinkDomains: ["app.example.com"],
      biometricUnlock: true
    },
    android: {
      packageName: "com.example.convict",
      minSdk: 28,
      targetSdk: 36,
      versionCode: 4,
      versionName: "2.0.0"
    },
    ios: {
      bundleId: "com.example.convict",
      appStoreId: "1234567890",
      deploymentTarget: "17.2",
      version: "2.0.0",
      build: 7
    }
  });
});

// Capacitor 9's iOS template builds for iOS 16.0. Capacitor 9's Android template builds for minSdkVersion 26 and targetSdkVersion 37, above Google Play's floor of 36 for
// new apps and updates since 31 August 2026.
test("normalizeMobileConfig applies Capacitor 9's iOS and Android defaults, and the other defaults, for missing fields", () => {
  const mobileConfig = normalizeMobileConfig({
    auth: {
      appLinkDomains: "app.example.com"
    },
    android: {
      minSdk: "bad",
      targetSdk: 0,
      versionCode: "",
      versionName: ""
    },
    ios: {
      deploymentTarget: "",
      build: "bad"
    }
  });

  assert.deepEqual(mobileConfig, {
    enabled: false,
    strategy: "",
    appId: "",
    appName: "",
    assetMode: "bundled",
    devServerUrl: "",
    apiBaseUrl: "",
    auth: {
      callbackPath: "/auth/login",
      customScheme: "",
      appLinkDomains: ["app.example.com"],
      biometricUnlock: false
    },
    android: {
      packageName: "",
      minSdk: 26,
      targetSdk: 37,
      versionCode: 1,
      versionName: "1.0.0"
    },
    ios: {
      bundleId: "",
      appStoreId: "",
      deploymentTarget: "16.0",
      version: "1.0.0",
      build: 1
    }
  });
});

test("normalizeMobileConfig preserves explicit false values from string input", () => {
  const mobileConfig = normalizeMobileConfig({
    enabled: "false"
  });

  assert.equal(mobileConfig.enabled, false);
});

test("normalizeMobileConfig rejects invalid assetMode values", () => {
  assert.throws(
    () => normalizeMobileConfig({
      assetMode: "weird"
    }),
    /config\.mobile\.assetMode must be "bundled" or "dev_server"\./u
  );
});
