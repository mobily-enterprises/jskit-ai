import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Fastify from "fastify";
import { defineConfig } from "vite";
import { createInstalledRuntime } from "@jskit-ai/kernel/server/platform";
import { silentLogger } from "@jskit-ai/kernel/server/runtime/logger";

// The application an editor's preview frames, served by Fastify through JSKIT's installed runtime, and the editor's
// page, both answered by this fixture's preview server (the fixture host serves its build, so the preview server's
// middleware answers). A test opens the editor on another site than the application's (browserTest.mjs's otherSite()).
//
// - POST /__framing/application `{ env, config }` starts the application afresh with that environment and config.
// - GET /__framing/editor?app=URL is the editor's page, whose iframe frames URL.
// - Every other request is the application's, once started.

// The page an editor's preview shows: an inline script stands in for the bridge the preview injects.
const APPLICATION_PAGE = `<!doctype html><html><body><p>Application page</p>
<script>document.body.insertAdjacentHTML("beforeend", "<p>Bridge ran</p>");</script></body></html>`;

const escapeAttribute = (value) => String(value).replace(/&/gu, "&amp;").replace(/"/gu, "&quot;").replace(/</gu, "&lt;");

async function readJson(request) {
  let text = "";
  for await (const chunk of request) text += chunk;
  return JSON.parse(text || "{}");
}

export default defineConfig({
  root: fileURLToPath(new URL("./", import.meta.url)),
  plugins: [{
    name: "framed-application",
    configurePreviewServer(server) {
      let application = null;
      async function stopApplication() {
        const stopping = application;
        application = null;
        if (!stopping) return;
        await stopping.app.close();
        await rm(stopping.appRoot, { recursive: true, force: true });
      }
      server.httpServer?.once("close", () => {
        stopApplication().catch(() => {});
      });

      server.middlewares.use(async (request, response, next) => {
        const url = new URL(request.url, "http://fixture");
        try {
          if (url.pathname === "/__framing/application" && request.method === "POST") {
            const { env = {}, config = {} } = await readJson(request);
            await stopApplication();
            const appRoot = await mkdtemp(path.join(tmpdir(), "jskit-framing-"));
            await writeFile(path.join(appRoot, "package.json"), JSON.stringify({ name: "fixture-app", private: true }));
            const app = Fastify();
            application = { app, appRoot };
            await createInstalledRuntime({ appRoot, config, env, logger: silentLogger, fastify: app });
            app.get("/", async (_request, reply) => reply.type("text/html; charset=utf-8").send(APPLICATION_PAGE));
            await app.ready();
            response.setHeader("content-type", "application/json");
            response.end(JSON.stringify({ ok: true }));
            return;
          }
          if (url.pathname === "/__framing/editor") {
            response.setHeader("content-type", "text/html; charset=utf-8");
            response.end("<!doctype html><html><body><p>Editor</p>" +
              `<iframe title="Preview" src="${escapeAttribute(url.searchParams.get("app") || "")}"></iframe></body></html>`);
            return;
          }
        } catch (error) {
          next(error);
          return;
        }
        if (!application) {
          next();
          return;
        }
        application.app.routing(request, response);
      });
    }
  }]
});
