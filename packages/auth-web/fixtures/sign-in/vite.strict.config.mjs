import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { mergeConfig } from "vite";
import { noAppProfiles } from "@jskit-ai/auth-core/server/noAppProfiles";
import { createLocalFileBackend } from "../../../auth-provider-local-core/src/server/lib/index.js";
import { createService, oidcProviderEntry, startOidcProvider } from "../../../auth-provider-local-core/test-support/oauthHarness.js";
import { attribute, authStackPlugin, startAuthApi } from "./authStack.mjs";
import signIn from "./vite.config.mjs";

// The sign-in fixture with the real auth routes, auth policy and local auth behind its /api (authStack.mjs), and a
// Google stand-in (an OpenID Connect provider with a consent page) that is the whole other site: every request that
// reaches the host by its other name is the provider's, but the test-only routes. A test reads what reached the app's
// server, each request with the names of the cookies it carried, with GET /__auth-stack/requests, and forgets them with
// DELETE; registers an account with POST /__auth-stack/register `{ email, password }`; and opens a webmail page with one
// link into the app at GET /__auth-stack/webmail?link=URL on the other site.
export default mergeConfig(signIn, {
  plugins: [authStackPlugin("strict-cookie-stack", async ({ appUrl, otherSiteUrl, env = {}, cleanups }) => {
    const storeDir = await fs.mkdtemp(path.join(os.tmpdir(), "jskit-auth-web-same-site-"));
    cleanups.push(() => fs.rm(storeDir, { recursive: true, force: true }));
    const issuer = await startOidcProvider({ appUrl, consentPage: true, issuer: otherSiteUrl });
    cleanups.push(() => issuer.close());
    const authService = createService({
      backend: createLocalFileBackend({ storeDir }),
      oauthProviders: [oidcProviderEntry(issuer)],
      profileProjector: noAppProfiles,
      env: { APP_PUBLIC_URL: appUrl, ...env }
    });
    const cookieNames = (header) => String(header || "").split(";").map((pair) => pair.split("=")[0].trim()).filter(Boolean).sort();
    const requests = [];
    const api = await startAuthApi({
      authService,
      env,
      cleanups,
      onRequest: async (request) => {
        requests.push({ key: `${request.method} ${request.url.split("?")[0]}`, cookies: cookieNames(request.headers.cookie) });
      }
    });
    return {
      api,
      otherSite: issuer.handle,
      routes: {
        "GET /__auth-stack/requests": async () => requests,
        "DELETE /__auth-stack/requests": async () => {
          requests.length = 0;
          return { ok: true };
        },
        "POST /__auth-stack/register": async ({ email, password }) => {
          await authService.register({ email, password });
          return { ok: true };
        },
        "GET /__auth-stack/webmail": async (_body, url) =>
          `<!doctype html><title>Inbox</title><a href="${attribute(url.searchParams.get("link") || "")}">Open your account</a>`
      }
    };
  })]
});
