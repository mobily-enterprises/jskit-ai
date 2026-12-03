import { AppError } from "@jskit-ai/kernel/server/runtime/errors";

// The oldest native app version the server still serves, per platform. An app sends its version and platform on every
// request; one below its platform's floor is answered 426 and shows "please update". Web requests carry neither header
// and are never refused.

const APP_VERSION_HEADER = "x-jskit-app-version";
const APP_PLATFORM_HEADER = "x-jskit-platform";
const VERSION_PATTERN = /^\d+(?:\.\d+){0,3}$/u;
const FLOOR_VARIABLES = Object.freeze({
  ios: "APP_MIN_VERSION_IOS",
  android: "APP_MIN_VERSION_ANDROID"
});

/**
 * Compares two dotted version numbers ("2.10" is newer than "2.9"; a missing part is 0).
 * @param {string} left
 * @param {string} right
 * @returns {number} Below 0 when left is older, 0 when equal, above 0 when newer.
 */
function compareVersions(left, right) {
  const leftParts = left.split(".").map(Number);
  const rightParts = right.split(".").map(Number);
  for (let index = 0; index < Math.max(leftParts.length, rightParts.length); index += 1) {
    const difference = (leftParts[index] || 0) - (rightParts[index] || 0);
    if (difference !== 0) {
      return difference;
    }
  }
  return 0;
}

/**
 * The floors the environment sets; a platform without one has none. A floor that is not a dotted version stops startup.
 * @param {import("@jskit-ai/kernel/server/types").RuntimeEnv} env
 * @returns {{ ios: string, android: string }}
 */
function readVersionFloors(env) {
  const floors = { ios: "", android: "" };
  for (const [platform, variable] of Object.entries(FLOOR_VARIABLES)) {
    const value = String(env[variable] || "").trim();
    if (value && !VERSION_PATTERN.test(value)) {
      throw new TypeError(`${variable} must be a dotted version such as 2.4.0, not ${JSON.stringify(value)}.`);
    }
    floors[platform] = value;
  }
  return Object.freeze(floors);
}

/**
 * Refuses a request from an app below its platform's floor with 426 and `mobile_update_required`.
 * @param {{ ios: string, android: string }} floors
 * @param {Record<string, string | string[] | undefined>} headers
 */
function checkAppVersion(floors, headers) {
  const platform = String(headers[APP_PLATFORM_HEADER] || "");
  const version = String(headers[APP_VERSION_HEADER] || "").trim();
  const floor = platform === "ios" || platform === "android" ? floors[platform] : "";
  if (!floor || !VERSION_PATTERN.test(version) || compareVersions(version, floor) >= 0) {
    return;
  }
  throw new AppError(426, "This version of the app is no longer supported. Update it from the store.", {
    code: "mobile_update_required",
    params: { platform, minimumVersion: floor }
  });
}

export { APP_PLATFORM_HEADER, APP_VERSION_HEADER, checkAppVersion, compareVersions, readVersionFloors };
