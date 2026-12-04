import Fastify from "fastify";
import { AuthExtensionsProvider } from "@jskit-ai/auth-core/server/providers/AuthExtensionsProvider";
import { AuthFeature } from "@jskit-ai/auth-core/server/providers/AuthFeature";
import { AuthPolicyProvider } from "@jskit-ai/auth-core/server/providers/AuthPolicyProvider";
import { ActionProvider } from "@jskit-ai/kernel/server/actions";
import { HttpProvider } from "@jskit-ai/kernel/server/http";
import { EventProvider } from "@jskit-ai/kernel/server/runtime";
import { silentLogger } from "@jskit-ai/kernel/server/runtime/logger";
import { createCapabilityRuntime } from "@jskit-ai/kernel/shared/capabilities";
import { AuthWebFeature } from "../../src/server/AuthWebFeature.js";

// What vite.pass.config.mjs and vite.strict.config.mjs add to the sign-in fixture: the real auth routes, auth policy and
// local auth behind its /api, served by the fixture's preview server (the fixture host serves its build), with the
// pages of another site (an issuer, a provider, a webmail) that a test opens on the host's other loopback name
// (browserTest.mjs's otherSite()). The app's address is the one the browser uses, which only the test knows: it starts
// the stack with POST /__auth-stack `{ appUrl, otherSiteUrl, env }` before its first page, once per file; the stack
// stops when the fixture app does.
//
// `createStack({ appUrl, otherSiteUrl, env, cleanups })` answers the stack's started `api` (startAuthApi), its test-only `routes`
// (`"POST /__auth-stack/<name>": async (body, url) => value`, answered as JSON; a string value is answered as a page),
// and, optionally, `otherSite(request, response)`, which answers every other request that reaches the other site.

async function readJson(request) {
  let text = "";
  for await (const chunk of request) text += chunk;
  return JSON.parse(text || "{}");
}

/**
 * The Fastify app of the auth routes over `authService`, as an app's server runs them, started.
 * @param {{ authService: object, env: Record<string, string>, cleanups: Array<() => unknown>, onRequest?: Function }} options
 */
async function startAuthApi({ authService, env, cleanups, onRequest }) {
  const api = Fastify();
  cleanups.push(() => api.close());
  if (onRequest) api.addHook("onRequest", onRequest);
  const runtime = createCapabilityRuntime({
    inputs: {
      "auth.service": authService,
      "runtime.config": {},
      "runtime.env": { APP_ENV: "test", ...env },
      "runtime.fastify": api,
      "runtime.logger": silentLogger
    },
    providers: [EventProvider, ActionProvider, HttpProvider, AuthExtensionsProvider, AuthFeature, AuthPolicyProvider,
      AuthWebFeature]
  });
  await runtime.start();
  cleanups.push(() => runtime.shutdown());
  await api.ready();
  return api;
}

/** A Vite plugin that serves the stack `createStack` makes, as the header above describes. */
function authStackPlugin(name, createStack) {
  return {
    name,
    configurePreviewServer(server) {
      let starting = null;
      let startedFor = "";
      const cleanups = [];
      async function stop() {
        for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
      }
      server.httpServer?.once("close", () => {
        stop().catch(() => {});
      });

      server.middlewares.use(async (request, response, next) => {
        const url = new URL(request.url, "http://fixture");
        const json = (value) => {
          response.setHeader("content-type", "application/json");
          response.end(JSON.stringify(value ?? null));
        };
        try {
          if (url.pathname === "/__auth-stack" && request.method === "POST") {
            const options = await readJson(request);
            const key = JSON.stringify(options);
            if (starting && startedFor !== key) throw new Error(`The auth stack already serves ${startedFor}, not ${key}.`);
            startedFor = key;
            starting ??= createStack({ ...options, cleanups })
              .then((stack) => ({ ...stack, otherSiteHost: new URL(options.otherSiteUrl).host }));
            await starting;
            json({ ok: true });
            return;
          }
          const stack = starting ? await starting : null;
          if (!stack) {
            next();
            return;
          }
          const route = stack.routes[`${request.method} ${url.pathname}`];
          if (route) {
            const value = await route(request.method === "POST" ? await readJson(request) : {}, url);
            if (typeof value === "string") {
              response.setHeader("content-type", "text/html; charset=utf-8");
              response.end(value);
            } else {
              json(value);
            }
            return;
          }
          if (stack.otherSite && request.headers.host === stack.otherSiteHost) {
            stack.otherSite(request, response);
            return;
          }
          if (url.pathname.startsWith("/api/")) {
            stack.api.routing(request, response);
            return;
          }
          next();
        } catch (error) {
          response.statusCode = 500;
          json({ error: String(error?.stack || error) });
        }
      });
    }
  };
}

/** `value` escaped for an HTML attribute. */
function attribute(value) {
  return String(value).replace(/&/gu, "&amp;").replace(/"/gu, "&quot;").replace(/</gu, "&lt;");
}

export { attribute, authStackPlugin, startAuthApi };
