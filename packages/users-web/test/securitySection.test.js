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
  // The HTTP client and the shell's snackbar record what the section sends them, and the composables the options the
  // section gives them, so a test can drive those options as the composables would.
  "@jskit-ai/http-web/client":
    "export const getHttpWebClient = () => ({ request: async (path, options) => { globalThis.__securitySectionTest.requests.push({ path, options }); return {}; } });",
  "@jskit-ai/shell-web/client/directives/vPending": "export const vPending = { getSSRProps: ({ value }) => ({ 'data-pending': String(value) }) };",
  "@jskit-ai/shell-web/client/error":
    "export const useShellWebErrorRuntime = () => ({ report: (entry) => globalThis.__securitySectionTest.reports.push(entry) });",
  "@jskit-ai/shell-web/client/ui": "export const useShellUi = () => globalThis.__securitySectionTest.ui;",
  "../composables/useChangePassword.js":
    "export const useChangePassword = (options) => { globalThis.__securitySectionTest.changeOptions = options; return globalThis.__securitySectionTest.state; };",
  "../composables/useConfirmEmailAddress.js":
    "export const useConfirmEmailAddress = (options) => { globalThis.__securitySectionTest.confirmationOptions = options; return globalThis.__securitySectionTest.confirmation; };"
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
  confirmation: null,
  changeOptions: null,
  confirmationOptions: null,
  requests: [],
  reports: [],
  ui: { Button: stand("button", ["emphasis", "tone", "type"]) }
};

const VUETIFY = {
  VAlert: stand("div", ["type"]),
  VForm: stand("form"),
  VTextField: stand("input", ["autocomplete", "errorMessages", "readonly", "label", "type"])
};

/** useConfirmEmailAddress's state: nothing to confirm unless `needed`. */
function confirmation({ needed = false, sending = false, confirmationUrl = "" } = {}) {
  return {
    needed: ref(needed),
    sending: ref(sending),
    confirmationUrl: ref(confirmationUrl),
    sendLink() {}
  };
}

async function render(state, confirmationState = confirmation(), runtime = null) {
  globalThis.__securitySectionTest.state = state;
  globalThis.__securitySectionTest.confirmation = confirmationState;
  const SecuritySection = await importView();
  const root = createSSRApp({ render: () => h(SecuritySection, { runtime }) });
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

test("an account whose address isn't confirmed is told so, with a button that sends a confirmation link", async () => {
  const html = await render(change(), confirmation({ needed: true }));
  assert.match(html, /Your email address isn&#39;t confirmed\./u);
  assert.match(html, /<button[^>]*data-pending="false"[^>]*>\s*Send a confirmation link\s*<\/button>/u);
  assert.doesNotMatch(html, /Development: no email is sent/u);
  // Beside it the password form stays as it was.
  assert.match(html, /<form/u);

  const sending = await render(change(), confirmation({ needed: true, sending: true }));
  assert.match(sending, /<button[^>]*data-pending="true"[^>]*>\s*Send a confirmation link\s*<\/button>/u);
  assert.doesNotMatch(sending, /<button[^>]*disabled/u);
});

test("in development the confirmation link shows, since no email is sent", async () => {
  const url = "http://localhost:3000/auth/confirm?token=t";
  const html = await render(change(), confirmation({ needed: true, confirmationUrl: url }));
  assert.match(html, /Development: no email is sent, so here is the link\./u);
  assert.match(html, /<a[^>]*href="http:\/\/localhost:3000\/auth\/confirm\?token=t"[^>]*>http:\/\/localhost:3000\/auth\/confirm\?token=t<\/a>/u);
});

test("an account whose address is confirmed, or whose sign-in doesn't say, sees nothing about confirming it", async () => {
  const html = await render(change(), confirmation({ needed: false }));
  assert.doesNotMatch(html, /isn&#39;t confirmed|Send a confirmation link|Development: no email is sent/u);
});

/** A refusal or success as the section gives it to the shell's snackbar. */
const snackbar = (message, severity) => ({
  source: "users-web.security",
  message,
  intent: "action-feedback",
  severity,
  channel: "snackbar",
  dedupeKey: `users-web.security:${severity}:${message}`,
  dedupeWindowMs: 3000
});

test("a password change is POSTed to the security settings as a JSON:API user-password-changes resource, its refusal and success in the snackbar", async () => {
  const status = { authMethods: [{ kind: "password", configured: true, enabled: true }] };
  await render(change(), confirmation(), { security: { status: ref(status) } });
  const { changeOptions: options } = globalThis.__securitySectionTest;
  globalThis.__securitySectionTest.requests = [];
  globalThis.__securitySectionTest.reports = [];

  // The account's security status from the settings decides which form shows.
  assert.deepEqual(options.securityStatus.value, status);
  const body = { currentPassword: "old", newPassword: "new", confirmPassword: "new" };
  await options.request(body);
  assert.deepEqual(globalThis.__securitySectionTest.requests, [{
    path: "/api/settings/security/change-password",
    options: { method: "POST", body, transport: { kind: "jsonapi-resource", requestType: "user-password-changes", responseKind: "meta" } }
  }]);

  options.report("Current password is invalid.");
  options.announce("Your password has been changed.");
  assert.deepEqual(globalThis.__securitySectionTest.reports, [
    snackbar("Current password is invalid.", "error"),
    snackbar("Your password has been changed.", "success")
  ]);
});

test("a confirmation link is POSTed to the email confirmation settings as a JSON:API user-email-confirmations resource, its refusal and success in the snackbar", async () => {
  await render(change(), confirmation({ needed: true }));
  const { confirmationOptions: options } = globalThis.__securitySectionTest;
  globalThis.__securitySectionTest.requests = [];
  globalThis.__securitySectionTest.reports = [];

  // Without settings there is no status, so nothing is known to need confirming.
  assert.equal(options.securityStatus.value, null);
  await options.request();
  assert.deepEqual(globalThis.__securitySectionTest.requests, [{
    path: "/api/settings/security/email/confirm",
    options: { method: "POST", body: {}, transport: { kind: "jsonapi-resource", requestType: "user-email-confirmations", responseKind: "meta" } }
  }]);

  options.report("Too many links.");
  options.announce("Link sent.");
  assert.deepEqual(globalThis.__securitySectionTest.reports, [snackbar("Too many links.", "error"), snackbar("Link sent.", "success")]);
});
