import { surfaceAccessPolicies } from "./surfaceAccessPolicies.js";

export const config = {};

config.surfaceModeAll = "all";
config.surfaceDefaultId = "home";
config.webRootAllowed = "no";
config.surfaceAccessPolicies = surfaceAccessPolicies;
config.mobile = {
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
    appLinkDomains: [],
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
};
config.surfaceDefinitions = {};
config.surfaceDefinitions.home = {
  id: "home",
  label: "Home",
  pagesRoot: "home",
  enabled: true,
  requiresAuth: false,
  requiresWorkspace: false,
  accessPolicyId: "public",
  origin: ""
};
