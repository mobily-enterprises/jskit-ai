import assert from "node:assert/strict";
import test from "node:test";
import { reactive } from "vue";
import { useIntegrationConfiguration } from "../src/client/useIntegrationConfiguration.js";
import { probeDefinition } from "./fixtures/probe.js";

/**
 * The composable over a configuration, as the component uses it: each emitted configuration becomes the next
 * modelValue, as the parent's v-model gives it back. `emitted` keeps every emitted configuration.
 */
function edit(modelValue, integrationId = "probe") {
  const props = reactive({ provider: probeDefinition, integrationId, modelValue });
  const emitted = [];
  const editor = useIntegrationConfiguration({
    props,
    emit: (event, configuration) => {
      assert.equal(event, "update:modelValue");
      emitted.push(configuration);
      props.modelValue = configuration;
    }
  });
  return { editor, emitted, current: () => props.modelValue };
}

const apiKeyProbe = (fields = {}) => ({
  provider: "probe-service", accountMode: "per-user", scopes: [],
  authentication: { method: "api-key", secretRef: "env:PROBE_KEY" }, settings: { tier: "basic" }, ...fields
});
const oauthProbe = (fields = {}) => apiKeyProbe({ authentication: { method: "oauth2", registrationRef: "probe" }, ...fields });

test("the assistant switch and default permission write the whole policy, and a new default resets every action's choice", () => {
  const { editor, current } = edit({ schemaVersion: 1, registrations: {}, integrations: { probe: apiKeyProbe() } });
  editor.editAssistantPolicy({ enabled: false });
  assert.deepEqual(current().integrations.probe.assistantPolicy, { enabled: false, defaultPermission: "ask", actions: {} });
  editor.editAssistantPolicy({ enabled: true });
  editor.editAssistantPolicy({ actions: { send: "deny", read: "allow" } });
  assert.deepEqual(current().integrations.probe.assistantPolicy, { enabled: true, defaultPermission: "ask", actions: { send: "deny", read: "allow" } });
  // "Manage all permissions": the component sends the new default with no actions.
  editor.editAssistantPolicy({ defaultPermission: "allow", actions: {} });
  assert.deepEqual(current().integrations.probe.assistantPolicy, { enabled: true, defaultPermission: "allow", actions: {} });
});

test("leaving OAuth drops the integration's own registration only while it is empty and no other integration uses it", () => {
  const ownEmpty = { source: "own", clientId: "", grantType: "client_credentials", clientSecretRef: "env:PROBE_CLIENT_SECRET" };
  const toApiKey = { authentication: { method: "api-key", secretRef: "env:PROBE_KEY" } };

  const alone = edit({ schemaVersion: 1, registrations: { probe: ownEmpty }, integrations: { probe: oauthProbe() } });
  alone.editor.editIntegration(toApiKey);
  assert.deepEqual(alone.current().registrations, {});
  assert.deepEqual(alone.current().integrations.probe.authentication, toApiKey.authentication);

  const filled = edit({ schemaVersion: 1, registrations: { probe: { ...ownEmpty, clientId: "probe-client" } }, integrations: { probe: oauthProbe() } });
  filled.editor.editIntegration(toApiKey);
  assert.deepEqual(Object.keys(filled.current().registrations), ["probe"], "a registration with a client id is kept");

  const shared = edit({ schemaVersion: 1, registrations: { probe: ownEmpty }, integrations: { probe: oauthProbe(), other: oauthProbe() } });
  shared.editor.editIntegration(toApiKey);
  assert.deepEqual(Object.keys(shared.current().registrations), ["probe"], "a registration another integration uses is kept");

  const renamed = edit({ schemaVersion: 1, registrations: { probe: ownEmpty }, integrations: { probe: oauthProbe({ displayName: "Probe" }) } });
  renamed.editor.editIntegration({ displayName: undefined });
  assert.equal(Object.hasOwn(renamed.current().integrations.probe, "displayName"), false, "an undefined change removes the field");
  assert.deepEqual(Object.keys(renamed.current().registrations), ["probe"], "a change that is not the authentication keeps it");
});

test("choosing OAuth makes the integration's own registration for its first flow, with that flow's scopes and an account it allows", () => {
  const { editor, current, emitted } = edit({ schemaVersion: 1, registrations: {}, integrations: { probe: apiKeyProbe() } });
  editor.editAuthentication("oauth2");
  assert.equal(emitted.length, 1);
  const { probe } = current().integrations;
  assert.deepEqual(probe.authentication, { method: "oauth2", registrationRef: "probe" });
  assert.deepEqual(probe.scopes, ["service.read"]);
  assert.equal(probe.accountMode, "assistant", "a service account cannot connect as each app user");
  assert.equal(current().registrations.probe.grantType, "client_credentials");
  assert.equal(current().registrations.probe.clientSecretRef, "env:PROBE_CLIENT_SECRET");
  assert.equal(Object.hasOwn(current().registrations.probe, "callbackUrlRef"), false);

  const taken = edit({ schemaVersion: 1, registrations: { probe: { source: "shared" } }, integrations: { probe: apiKeyProbe() } });
  taken.editor.editAuthentication("oauth2");
  assert.equal(taken.current().integrations.probe.authentication.registrationRef, "probe-2", "a taken id gets the next free suffix");
  assert.equal(taken.current().registrations["probe-2"].clientSecretRef, "env:PROBE_2_CLIENT_SECRET");
});

test("a new OAuth flow keeps only the scopes it allows, drops a service account's callback, and moves off per-user", () => {
  const registration = { source: "own", clientId: "c", callbackUrlRef: "env:PROBE_CALLBACK_URL", clientSecretRef: "env:PROBE_CLIENT_SECRET" };
  const { editor, current } = edit({ schemaVersion: 1, registrations: { probe: registration }, integrations: { probe: oauthProbe({ scopes: ["user.read"] }) } });
  editor.editGrantType("client_credentials");
  assert.equal(current().registrations.probe.grantType, "client_credentials");
  assert.equal(Object.hasOwn(current().registrations.probe, "callbackUrlRef"), false);
  assert.equal(current().registrations.probe.clientSecretRef, "env:PROBE_CLIENT_SECRET");
  assert.deepEqual(current().integrations.probe.scopes, [], "user.read is not the service account flow's");
  assert.equal(current().integrations.probe.accountMode, "assistant");

  editor.editGrantType("authorization_code");
  assert.equal(current().integrations.probe.accountMode, "assistant", "user consent keeps the account mode chosen");
});

test("a setting change recomputes the required scopes and an account mode the new settings allow", () => {
  const registration = { source: "own", clientId: "c", grantType: "client_credentials", clientSecretRef: "env:PROBE_CLIENT_SECRET" };
  const { editor, current } = edit({ schemaVersion: 1, registrations: { probe: registration }, integrations: { probe: oauthProbe({ accountMode: "shared", settings: { tier: "full" } }) } });
  editor.editSetting("tier", "basic");
  const { probe } = current().integrations;
  assert.deepEqual(probe.settings, { tier: "basic" });
  assert.deepEqual(probe.scopes, ["service.read"], "the flow's required scope is added");
  assert.equal(probe.accountMode, "per-user", "the basic tier allows no shared account");
  assert.deepEqual(probe.authentication, { method: "oauth2", registrationRef: "probe" }, "the method stays while the settings allow it");

  editor.editSetting("tier", "");
  assert.deepEqual(current().integrations.probe.settings, {}, "an emptied setting is removed");
});
