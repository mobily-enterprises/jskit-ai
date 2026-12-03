import { readFileSync } from "node:fs";

const SERVICE_WORKER_PATH = "/jskit-sw.js";
const SERVICE_WORKER = readFileSync(new URL("../client/serviceWorker/jskit-sw.js", import.meta.url), "utf8");

/**
 * Serves JSKIT's service worker at the site's root, so it controls the whole site (`Service-Worker-Allowed: /`), and
 * never from a long cache, so a new release's worker replaces the old one.
 * @param {import("@jskit-ai/kernel/server/types").RuntimeRouter} router
 */
function registerServiceWorkerRoutes(router) {
  router.register("GET", SERVICE_WORKER_PATH, {
    auth: "public",
    meta: { tags: ["push"], summary: "Serve JSKIT's service worker, which shows web push notifications." }
  }, async function serveServiceWorker(_request, reply) {
    reply
      .header("content-type", "text/javascript; charset=utf-8")
      .header("service-worker-allowed", "/")
      .header("cache-control", "no-cache")
      .send(SERVICE_WORKER);
  });
}

export { SERVICE_WORKER_PATH, registerServiceWorkerRoutes };
