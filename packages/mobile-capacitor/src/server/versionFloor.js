import { AppError } from "@jskit-ai/kernel/server/runtime/errors";
import { compareVersions, isVersion } from "../shared/bundleManifest.js";

// The oldest app the server still serves. An app sends its native version and platform on every request, and the
// version of the screens it runs (its live bundle); one below a floor is answered 426. Below the native floor
// (APP_MIN_VERSION_IOS, APP_MIN_VERSION_ANDROID) the app shows "please update" and the person updates from the store;
// below the bundle floor (APP_MIN_BUNDLE_VERSION) the app fetches the current bundle and starts it at once. The 426
// says which in `x-jskit-update-required` ("native" or "bundle"). Web requests carry none of the headers and are never
// refused.

const APP_VERSION_HEADER = "x-jskit-app-version";
const APP_PLATFORM_HEADER = "x-jskit-platform";
const BUNDLE_VERSION_HEADER = "x-jskit-bundle-version";
const UPDATE_REQUIRED_HEADER = "x-jskit-update-required";
const FLOOR_VARIABLES = Object.freeze({
  ios: "APP_MIN_VERSION_IOS",
  android: "APP_MIN_VERSION_ANDROID",
  bundle: "APP_MIN_BUNDLE_VERSION"
});

/**
 * The floors the environment sets; one it leaves empty is none. A floor that is not a dotted version stops startup.
 * @param {import("@jskit-ai/kernel/server/types").RuntimeEnv} env
 * @returns {{ ios: string, android: string, bundle: string }}
 */
function readVersionFloors(env) {
  const floors = { ios: "", android: "", bundle: "" };
  for (const [floor, variable] of Object.entries(FLOOR_VARIABLES)) {
    const value = String(env[variable] || "").trim();
    if (value && !isVersion(value)) {
      throw new TypeError(`${variable} must be a dotted version such as 2.4.0, not ${JSON.stringify(value)}.`);
    }
    floors[floor] = value;
  }
  return Object.freeze(floors);
}

const below = (version, floor) => Boolean(floor) && isVersion(version) && compareVersions(version, floor) < 0;

/**
 * Which update an app's request needs: "native" below its platform's floor, "bundle" below the bundle floor, "" for
 * none (and for every web request).
 * @param {{ ios: string, android: string, bundle: string }} floors
 * @param {Record<string, string | string[] | undefined>} headers
 * @returns {"native" | "bundle" | ""}
 */
function requiredUpdate(floors, headers) {
  const platform = String(headers[APP_PLATFORM_HEADER] || "");
  if (platform !== "ios" && platform !== "android") {
    return "";
  }
  if (below(String(headers[APP_VERSION_HEADER] || "").trim(), floors[platform])) {
    return "native";
  }
  return below(String(headers[BUNDLE_VERSION_HEADER] || "").trim(), floors.bundle) ? "bundle" : "";
}

/**
 * Refuses a request from an app below a floor with 426: `mobile_update_required` below the native floor,
 * `mobile_bundle_update_required` below the bundle floor.
 * @param {{ ios: string, android: string, bundle: string }} floors
 * @param {Record<string, string | string[] | undefined>} headers
 */
function checkAppVersion(floors, headers) {
  const update = requiredUpdate(floors, headers);
  if (update === "native") {
    const platform = String(headers[APP_PLATFORM_HEADER]);
    throw new AppError(426, "This version of the app is no longer supported. Update it from the store.", {
      code: "mobile_update_required",
      params: { platform, minimumVersion: floors[platform] }
    });
  }
  if (update === "bundle") {
    throw new AppError(426, "This app's screens are out of date. It updates them now.", {
      code: "mobile_bundle_update_required",
      params: { minimumVersion: floors.bundle }
    });
  }
}

export {
  APP_PLATFORM_HEADER,
  APP_VERSION_HEADER,
  BUNDLE_VERSION_HEADER,
  UPDATE_REQUIRED_HEADER,
  checkAppVersion,
  compareVersions,
  readVersionFloors,
  requiredUpdate
};
