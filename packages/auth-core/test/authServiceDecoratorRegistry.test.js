import assert from "node:assert/strict";
import test from "node:test";
import { createAuthExtensions, invitationAsGiven } from "../src/server/authExtensions.js";
import { applyAuthServiceDecorators, registerAuthServiceDecorator } from "../src/server/authServiceDecoratorRegistry.js";

test("auth.extensions applies service decorators in declared order", () => {
  const extensions = createAuthExtensions();
  registerAuthServiceDecorator(extensions, {
    decoratorId: "zeta",
    order: 50,
    decorateAuthService(service) {
      return { ...service, trace: [...service.trace, "zeta"] };
    }
  });
  registerAuthServiceDecorator(extensions, {
    decoratorId: "alpha",
    order: 10,
    decorateAuthService(service) {
      return { ...service, trace: [...service.trace, "alpha"] };
    }
  });
  assert.deepEqual(applyAuthServiceDecorators(extensions, { trace: [] }).trace, ["alpha", "zeta"]);
  assert.deepEqual(extensions.diagnostics().serviceDecoratorIds, ["alpha", "zeta"]);
});

test("auth.extensions rejects invalid results and late registration", () => {
  const extensions = createAuthExtensions();
  registerAuthServiceDecorator(extensions, {
    decoratorId: "invalid",
    decorateAuthService() {
      return null;
    }
  });
  assert.throws(() => applyAuthServiceDecorators(extensions, {}), /must return an auth service object/);
  assert.throws(() => registerAuthServiceDecorator(extensions, {
    decoratorId: "late",
    decorateAuthService(service) { return service; }
  }), /registration is closed/);
});

test("auth.extensions refuses an id registered twice and an extension without its method or id", () => {
  const extensions = createAuthExtensions();
  const decorator = { decoratorId: "audit", decorateAuthService: (service) => service };
  registerAuthServiceDecorator(extensions, decorator);
  assert.throws(() => registerAuthServiceDecorator(extensions, { ...decorator, decoratorId: " audit " }), {
    name: "Error",
    message: 'Auth service decorator "audit" is duplicated.'
  });
  // The same id under another kind of extension is a different extension.
  extensions.registerPolicyContextResolver({ resolverId: "audit", resolveAuthPolicyContext: () => null });
  assert.throws(() => extensions.registerPolicyContextResolver({ resolverId: "missing" }), {
    name: "TypeError",
    message: "Auth policy context resolver requires resolveAuthPolicyContext()."
  });
  assert.throws(() => extensions.registerInvitationContextResolver({ resolverId: "  ", resolveInvitationContext() {} }), {
    name: "TypeError",
    message: "Auth invitation context resolver requires resolverId."
  });
  assert.deepEqual(extensions.diagnostics().serviceDecoratorIds, ["audit"]);
  assert.deepEqual(extensions.diagnostics().policyContextResolverIds, ["audit"]);
  assert.deepEqual(extensions.diagnostics().invitationContextResolverIds, []);
});

test("auth.extensions answers the invitation as given without a resolver, the one registered, and refuses two", async () => {
  const none = createAuthExtensions();
  const asGiven = none.resolveInvitationContextResolver();
  assert.equal(asGiven, invitationAsGiven);
  assert.deepEqual(await asGiven.resolveInvitationContext({ token: "tok", source: "link", extra: true }), {
    token: "tok",
    source: "link"
  });

  const workspaces = { resolverId: "workspaces", resolveInvitationContext: async () => ({ token: "w" }) };
  const one = createAuthExtensions();
  one.registerInvitationContextResolver(workspaces);
  const resolved = one.resolveInvitationContextResolver();
  assert.equal(resolved.resolverId, "workspaces");
  assert.deepEqual(await resolved.resolveInvitationContext({ token: "tok" }), { token: "w" });

  const two = createAuthExtensions();
  two.registerInvitationContextResolver({ ...workspaces, order: 5 });
  two.registerInvitationContextResolver({ resolverId: "billing", order: 1, resolveInvitationContext: async () => null });
  assert.throws(() => two.resolveInvitationContextResolver(), {
    message: "Auth invitation context resolver is ambiguous: billing, workspaces."
  });
});
