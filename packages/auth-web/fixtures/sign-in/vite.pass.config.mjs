import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { mergeConfig } from "vite";
import { createLocalAuthService, createLocalFileBackend } from "../../../auth-provider-local-core/src/server/lib/index.js";
import { localServiceOptions } from "../../../auth-provider-local-core/test-support/localService.js";
import { createPassIssuer, passIdentityByEmail, passwordlessAccount } from "../../../auth-provider-local-core/test-support/passSignInScenario.js";
import { attribute, authStackPlugin, startAuthApi } from "./authStack.mjs";
import signIn from "./vite.config.mjs";

// The sign-in fixture with the real auth routes, auth policy and local auth behind its /api (authStack.mjs), trusting a
// pass issuer whose page is on the other site. The issuer's keys stay here: a test asks for a pass with
// POST /__auth-stack/pass `{ subject, now? }`, and opens the issuer's page, which posts it to the app's pass sign-in route
// as a form as soon as it loads, at GET /__auth-stack/issuer?pass=PASS on the other site.
export default mergeConfig(signIn, {
  plugins: [authStackPlugin("pass-sign-in-stack", async ({ appUrl, env: appEnv = {}, cleanups }) => {
    const storeDir = await fs.mkdtemp(path.join(os.tmpdir(), "jskit-auth-web-pass-"));
    cleanups.push(() => fs.rm(storeDir, { recursive: true, force: true }));
    const issuer = createPassIssuer();
    const env = { ...issuer.env, ...appEnv };
    const backend = createLocalFileBackend({ storeDir });
    await backend.withTransaction((tx) => tx.users.create(passwordlessAccount({ id: "usr_ada", email: "ada@example.com", displayName: "Ada" })));
    const authService = createLocalAuthService({
      ...localServiceOptions({ env: { APP_PUBLIC_URL: appUrl, ...env } }),
      backend,
      passIdentity: passIdentityByEmail(backend)
    });
    return {
      api: await startAuthApi({ authService, env, cleanups }),
      routes: {
        "POST /__auth-stack/pass": async ({ subject, now }) => ({ pass: issuer.pass(subject, now === undefined ? {} : { now }) }),
        "GET /__auth-stack/issuer": async (_body, url) => `<!doctype html><title>Opening the app</title>
<form method="post" action="${attribute(`${appUrl}/api/login/pass`)}"><input type="hidden" name="pass" value="${attribute(url.searchParams.get("pass") || "")}"></form>
<script>document.forms[0].submit();</script>`
      }
    };
  })]
});
