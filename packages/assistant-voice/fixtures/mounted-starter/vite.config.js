import { fileURLToPath, pathToFileURL } from "node:url";
import { mergeConfig } from "vite";
import shipped from "../../examples/conversation/vite.config.js";

// The shipped conversation example, mounted as an application mounts it: its own Vite config, served from the example's
// folder (the fixture app's root, so package discovery reads the example's installed packages as in place), with the
// example's API (test/support/conversationExample.js, only its inference synthetic) mounted in this server. The paths
// the shipped config proxies to the API (its /api and the installed packages' own, with their WebSocket upgrades) are
// answered by that API here, so the preview server proxies nothing.
//
// - POST /__voice/start `{ origin }` starts the API afresh for a test whose page is on `origin`, and POST /__voice/stop
//   ends it, answering what the API's own checks found as the test ended (its `after`).
// - GET /__voice/state: the inference requests (each one's body) and the realtime connections so far.
// - POST /__voice/until `{ requests, description }` waits, as the support's until() does, until there are that many.
// - POST /__voice/text `{ request, value }` streams `value` to an inference request; POST /__voice/finish
//   `{ request }` ends it.
const exampleMain = fileURLToPath(new URL("../../examples/conversation/main.js", import.meta.url));
// Loaded natively, when a test starts the API, never bundled into this config: its module refuses database imports while
// a test runs, and loads the example's server under that refusal.
const support = pathToFileURL(fileURLToPath(new URL("../../test/support/conversationExample.js", import.meta.url))).href;

async function readJson(request) {
  let text = "";
  for await (const chunk of request) text += chunk;
  return JSON.parse(text || "{}");
}

export default mergeConfig(shipped, {
  preview: { proxy: {} },
  plugins: [{
    name: "mounted-voice-starter",
    // Mount the same shipped controls through Vue's public renderer for the feedback-target proof. Mutating an already
    // mounted child's props bypasses its parent and cannot prove this supported component input.
    transform(code, id) {
      if (id.split("?")[0] !== exampleMain) return null;
      return `${code}\nimport { createVNode, render } from "vue";\nglobalThis.__voiceFeedbackTestRenderer = { createVNode, render };\n`;
    },
    configurePreviewServer(server) {
      const apiPaths = Object.keys(server.config.server.proxy ?? {});
      const isApi = (url) => apiPaths.some((prefix) => url === prefix || url.startsWith(prefix.endsWith("/") ? prefix : `${prefix}/`) ||
        url.startsWith(`${prefix}?`));
      let test = null;

      async function stop() {
        const ending = test;
        test = null;
        if (!ending) return [];
        ending.ended.abort();
        const errors = [];
        for (const callback of ending.callbacks) {
          try {
            await callback();
          } catch (error) {
            errors.push(String(error?.stack || error));
          }
        }
        return errors;
      }
      server.httpServer?.once("close", () => {
        stop().catch(() => {});
      });
      server.httpServer?.on("upgrade", (request, socket, head) => {
        if (test?.f && isApi(request.url)) test.f.app.server.emit("upgrade", request, socket, head);
        else socket.destroy();
      });

      server.middlewares.use(async (request, response, next) => {
        const url = new URL(request.url, "http://fixture");
        const json = (status, value) => {
          response.statusCode = status;
          response.setHeader("content-type", "application/json");
          response.end(JSON.stringify(value));
        };
        try {
          if (request.method === "POST" && url.pathname === "/__voice/start") {
            const { origin } = await readJson(request);
            const errors = await stop();
            if (errors.length > 0) throw new Error(errors.join("\n"));
            const { fixture } = await import(support);
            const ended = new AbortController();
            const callbacks = [];
            test = { ended, callbacks, f: null };
            test.f = await fixture({ after: (callback) => callbacks.push(callback), signal: ended.signal }, { origin, mounted: true });
            json(200, { ok: true });
            return;
          }
          if (request.method === "POST" && url.pathname === "/__voice/stop") {
            const errors = await stop();
            json(errors.length > 0 ? 500 : 200, { errors });
            return;
          }
          const f = test?.f;
          if (url.pathname.startsWith("/__voice/") && !f) throw new Error("No test has started the example's API.");
          if (request.method === "GET" && url.pathname === "/__voice/state") {
            json(200, { requests: f.requests.map(({ body }) => ({ body })), socketConnections: f.socketConnections() });
            return;
          }
          if (request.method === "POST" && url.pathname === "/__voice/until") {
            const { requests, description } = await readJson(request);
            await f.until(() => f.requests.length === requests, description);
            json(200, { ok: true });
            return;
          }
          if (request.method === "POST" && url.pathname === "/__voice/text") {
            const { request: index, value } = await readJson(request);
            f.requests[index].text(value);
            json(200, { ok: true });
            return;
          }
          if (request.method === "POST" && url.pathname === "/__voice/finish") {
            const { request: index } = await readJson(request);
            f.requests[index].finish();
            json(200, { ok: true });
            return;
          }
          if (f && isApi(url.pathname)) {
            f.app.server.emit("request", request, response);
            return;
          }
          next();
        } catch (error) {
          json(500, { error: String(error?.stack || error), cause: error?.cause ? String(error.cause) : undefined });
        }
      });
    }
  }]
});
