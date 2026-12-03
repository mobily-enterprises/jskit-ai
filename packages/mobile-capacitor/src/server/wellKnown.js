import { normalizeMobileConfig } from "@jskit-ai/kernel/shared/support/mobileConfig";

// The files that let iOS and Android open the app for its own web links (Universal Links, App Links). Each is served
// at its fixed path, as JSON, never through a redirect, which both systems refuse.

const APPLE_PATH = "/.well-known/apple-app-site-association";
const ANDROID_PATH = "/.well-known/assetlinks.json";
// The server's API and Apple's own path never open the app.
const EXCLUDED_PATHS = Object.freeze(["/api/*", "/.well-known/*"]);

/**
 * Apple's apple-app-site-association: the app (`<team id>.<bundle id>`) opens every path of the site but the API.
 * Null when the team id or the bundle id is not set.
 * @param {{ teamId: string, bundleId: string }} app
 */
function appleAppSiteAssociation({ teamId, bundleId }) {
  if (!teamId || !bundleId) return null;
  const appID = `${teamId}.${bundleId}`;
  return {
    applinks: {
      details: [{
        appIDs: [appID],
        components: [...EXCLUDED_PATHS.map((path) => ({ "/": path, exclude: true })), { "/": "/*" }]
      }]
    },
    webcredentials: { apps: [appID] }
  };
}

/**
 * Android's Digital Asset Links: the app (its package name and signing certificates' SHA-256 fingerprints) handles the
 * site's links. Null when either is not set.
 * @param {{ packageName: string, fingerprints: ReadonlyArray<string> }} app
 */
function assetLinks({ packageName, fingerprints }) {
  if (!packageName || !fingerprints.length) return null;
  return [{
    relation: ["delegate_permission/common.handle_all_urls", "delegate_permission/common.get_login_creds"],
    target: { namespace: "android_app", package_name: packageName, sha256_cert_fingerprints: [...fingerprints] }
  }];
}

/**
 * Both files from the application's config.mobile (the bundle id, the package name) and its settings:
 * `APP_IOS_TEAM_ID`, and `APP_ANDROID_CERT_SHA256` (comma-separated, the upload key's and Play app signing's).
 * @param {import("@jskit-ai/kernel/server/types").RuntimeConfig} config
 * @param {import("@jskit-ai/kernel/server/types").RuntimeEnv} env
 */
function readWellKnownFiles(config, env) {
  const mobile = normalizeMobileConfig(config?.mobile || {});
  const fingerprints = String(env.APP_ANDROID_CERT_SHA256 || "").split(",").map((value) => value.trim().toUpperCase()).filter(Boolean);
  return Object.freeze({
    [APPLE_PATH]: appleAppSiteAssociation({ teamId: String(env.APP_IOS_TEAM_ID || "").trim(), bundleId: mobile.ios.bundleId }),
    [ANDROID_PATH]: assetLinks({ packageName: mobile.android.packageName, fingerprints })
  });
}

/**
 * Serves each file at its path: 200 with JSON when it can be built, 404 when its settings are missing.
 * @param {import("@jskit-ai/kernel/server/types").RuntimeFastify} fastify
 * @param {ReturnType<typeof readWellKnownFiles>} files
 */
function registerWellKnownRoutes(fastify, files) {
  for (const [path, body] of Object.entries(files)) {
    fastify.get(path, { config: { authPolicy: "public" } }, async function serveWellKnown(_request, reply) {
      if (!body) {
        reply.code(404).send({ code: "mobile.wellKnown.unconfigured", error: "This app's link file is not configured." });
        return;
      }
      reply.header("content-type", "application/json").header("cache-control", "public, max-age=3600").send(JSON.stringify(body));
    });
  }
}

export { ANDROID_PATH, APPLE_PATH, readWellKnownFiles, registerWellKnownRoutes };
