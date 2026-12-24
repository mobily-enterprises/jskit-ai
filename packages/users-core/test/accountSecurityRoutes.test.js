import assert from "node:assert/strict";
import test from "node:test";
import Fastify from "fastify";
import { createActionCatalogue } from "@jskit-ai/kernel/server/actions";
import { createRouter } from "../../kernel/server/http/lib/router.js";
import { registerRoutes } from "../../kernel/server/http/lib/routeRegistration.js";
import { registerApiErrorHandler, registerJsonApiContentTypeParser } from "../../kernel/server/http/errorHandling.js";
import { createAccountSecurityActions } from "../src/server/accountSecurity/accountSecurityActions.js";
import { registerAccountSecurityRoutes } from "../src/server/accountSecurity/accountSecurityRoutes.js";
import { createService as createAccountSecurityService } from "../src/server/accountSecurity/accountSecurityService.js";

// The account security routes as an application serves them: users-core's service, actions and routes on Fastify,
// with the provider `authService` and the signed-in user 7.
async function securityApp(t, authService) {
  const accountSecurityService = createAccountSecurityService({
    userSettingsRepository: {},
    userProfilesRepository: {},
    authService,
    events: { async publish() {} }
  });
  const actions = createActionCatalogue();
  actions.register({ contributorId: "users.core", domain: "settings", actions: createAccountSecurityActions({ accountSecurityService }) });
  actions.registerContextContributor({ id: "test.actor", contribute: () => ({ actor: { id: "7" } }) });
  const router = createRouter();
  registerAccountSecurityRoutes(router, { authService });

  const app = Fastify();
  t.after(() => app.close());
  app.decorateRequest("user", null);
  app.addHook("onRequest", async (request) => {
    request.user = { id: "7" };
  });
  registerJsonApiContentTypeParser(app);
  registerApiErrorHandler(app);
  registerRoutes(app, { routes: router.list(), actions });
  return app;
}

function changePassword() {
  return {
    method: "POST",
    url: "/api/settings/security/change-password",
    headers: { "content-type": "application/vnd.api+json" },
    payload: {
      data: {
        type: "user-password-changes",
        attributes: { currentPassword: "old-password", newPassword: "new-password", confirmPassword: "new-password" }
      }
    }
  };
}

test("a password change's answer over HTTP says whether the provider signed the other sessions out", async (t) => {
  const signsOthersOut = await securityApp(t, {
    async changePassword() {
      return { session: null, otherSessionsSignedOut: true };
    }
  });

  const response = await signsOthersOut.inject(changePassword());

  // Before, the route's response schema had no otherSessionsSignedOut, so serializing the answer dropped it and the
  // person was never told their other devices were signed out.
  assert.equal(response.statusCode, 200, response.body);
  assert.equal(response.json().meta.otherSessionsSignedOut, true, response.body);
  assert.equal(response.json().meta.messageCode, "users.security.passwordUpdated");

  const keepsOthers = await securityApp(t, {
    async changePassword() {
      return { session: null };
    }
  });
  const kept = await keepsOthers.inject(changePassword());
  assert.equal(kept.statusCode, 200, kept.body);
  assert.equal(kept.json().meta.otherSessionsSignedOut, false, kept.body);
});
