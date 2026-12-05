import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

// push-web's own service worker at /jskit-sw.js, read from the package's source on each request, as PushWebFeature
// serves it in an application.
const WORKER = fileURLToPath(new URL("../../../src/client/serviceWorker/jskit-sw.js", import.meta.url));

function serveWorker(server) {
  server.middlewares.use("/jskit-sw.js", (_request, response) => {
    response.setHeader("content-type", "text/javascript");
    response.end(readFileSync(WORKER, "utf8"));
  });
}

export default defineConfig({
  root: fileURLToPath(new URL(".", import.meta.url)),
  server: { host: "127.0.0.1" },
  plugins: [{ name: "push-web-worker", configureServer: serveWorker, configurePreviewServer: serveWorker }]
});
