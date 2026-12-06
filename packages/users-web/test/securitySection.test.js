import assert from "node:assert/strict";
import test from "node:test";
import { createSSRApp, defineComponent, h, reactive, ref } from "vue";
import { renderToString } from "vue/server-renderer";
import { importComponent } from "../../../tooling/test-support/vueComponent.mjs";

// The Security section as the app renders it over useChangePassword's state, without a browser: the three password
// fields with their autocomplete and each one's error, Change password reading "Changing password…" while it runs and
// staying focusable, and an explanation instead of the form where the account has no password to change. Vuetify's
// components are stand-ins that show the props the section gives them, as attributes.
const VIEW = new URL("../src/client/account-settings/SecuritySection.vue", import.meta.url);
const STUBS = Object.freeze({
  "@jskit-ai/http-web/client": "export const getHttpWebClient = () => ({});",
  "@jskit-ai/shell-web/client/directives/vPending": "export const vPending = { getSSRProps: ({ value }) => ({ 'data-pending': String(value) }) };",
  "@jskit-ai/shell-web/client/error": "export const useShellWebErrorRuntime = () => ({ report() {} });",
  "@jskit-ai/shell-web/client/ui": "export const useShellUi = () => globalThis.__securitySectionTest.ui;",
  "../composables/useChangePassword.js": "export const useChangePassword = () => globalThis.__securitySectionTest.state;"
});

const importView = () => importComponent(VIEW, STUBS);

/** A Vuetify component as an element of `tag` carrying the props it was given, its slot inside. */
const stand = (tag, props = []) => defineComponent({
  inheritAttrs: false,
  props: Object.fromEntries(props.map((name) => [name, null])),
  setup: (given, { slots, attrs }) => () => h(tag, {
    ...Object.fromEntries(props.filter((name) => given[name] !== undefined && given[name] !== false).map((name) => [`data-${name}`, String(given[name])])),
    ...(attrs["data-pending"] ? { "data-pending": attrs["data-pending"] } : {})
  }, slots.default?.())
});

globalThis.__securitySectionTest = {
  state: null,
  ui: { Button: stand("button", ["emphasis", "tone", "type"]) }
};

const VUETIFY = {
  VAlert: stand("div", ["type"]),
  VForm: stand("form"),
  VTextField: stand("input", ["autocomplete", "errorMessages", "readonly", "label", "type"])
};

async function render(state) {
  globalThis.__securitySectionTest.state = state;
  const SecuritySection = await importView();
  const root = createSSRApp({ render: () => h(SecuritySection, { runtime: null }) });
  for (const [name, component] of Object.entries(VUETIFY)) root.component(name, component);
  return renderToString(root);
}

function change({ mode = "change", saving = false, errors = {} } = {}) {
  return {
    mode: ref(mode),
    currentPassword: ref("old"),
    newPassword: ref("new"),
    confirmPassword: ref("new"),
    errors: reactive({ currentPassword: "", newPassword: "", confirmPassword: "", ...errors }),
    saving: ref(saving),
    changePassword() {}
  };
}

test("the form asks for the current password, the new one and its confirmation, each as a password manager expects", async () => {
  const html = await render(change());
  assert.match(html, /<input[^>]*data-autocomplete="current-password"[^>]*data-label="Current password"[^>]*data-type="password"/u);
  assert.match(html, /<input[^>]*data-autocomplete="new-password"[^>]*data-label="New password"[^>]*data-type="password"/u);
  assert.match(html, /<input[^>]*data-autocomplete="new-password"[^>]*data-label="Confirm new password"[^>]*data-type="password"/u);
  assert.match(html, /<button data-emphasis="high" data-type="submit"[^>]*data-pending="false"[^>]*>\s*Change password\s*<\/button>/u);
});

test("each field shows its own error", async () => {
  const html = await render(change({
    errors: { currentPassword: "Current password is invalid.", newPassword: "Too short.", confirmPassword: "The new passwords don't match." }
  }));
  assert.match(html, /data-errormessages="Current password is invalid\."[^>]*data-label="Current password"/u);
  assert.match(html, /data-errormessages="Too short\."[^>]*data-label="New password"/u);
  assert.match(html, /data-errormessages="The new passwords don&#39;t match\."[^>]*data-label="Confirm new password"/u);
});

test("while the password changes, Change password stays focusable, reads Changing password…, and the fields keep their values", async () => {
  const html = await render(change({ saving: true }));
  assert.match(html, /<button[^>]*data-pending="true"[^>]*>\s*Changing password…\s*<\/button>/u);
  assert.doesNotMatch(html, /<button[^>]*disabled/u);
  assert.equal(html.match(/<input[^>]*data-readonly="true"/gu)?.length, 3);
});

test("an account without a password, with password sign-in turned off, or on a sign-in without passwords sees why, not the form", async () => {
  const notSet = await render(change({ mode: "notSet" }));
  assert.doesNotMatch(notSet, /<form/u);
  assert.match(notSet, /Your account has no password\. To set one, sign out and choose “Forgot password” on the sign-in page: we&#39;ll email you a link to set it\./u);

  const disabled = await render(change({ mode: "disabled" }));
  assert.doesNotMatch(disabled, /<form/u);
  assert.match(disabled, /Password sign-in is turned off for your account, so there is no password to change here\./u);

  const unavailable = await render(change({ mode: "unavailable" }));
  assert.doesNotMatch(unavailable, /<form/u);
  assert.match(unavailable, /You sign in to this app without a password, so there is none to change\./u);
});
