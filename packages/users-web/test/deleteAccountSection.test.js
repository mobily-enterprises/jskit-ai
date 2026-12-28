import assert from "node:assert/strict";
import test from "node:test";
import { createSSRApp, defineComponent, h, ref } from "vue";
import { renderToString } from "vue/server-renderer";
import { importComponent } from "../../../tooling/test-support/vueComponent.mjs";

// The account deletion section as the app renders it over useDeleteAccount's state, without a browser: the password
// field takes focus when the form opens and shows a wrong password beside it, Confirm reads "Deleting your account…"
// while it runs, and the authenticator code dialog is there for the server's step-up. Vuetify's components are
// stand-ins that show the props the section gives them, as attributes.
const VIEW = new URL("../src/client/account-settings/DeleteAccountSection.vue", import.meta.url);
const STUBS = Object.freeze({
  // The launch client, the HTTP client and the shell's snackbar record what the section sends them.
  "@jskit-ai/auth-web/client":
    "export const useAuthOAuthLaunchClient = () => ({ reauthorizeNatively: async (provider) => { globalThis.__deleteAccountTest.reauthorized.push(provider); return 'apple-code'; } });",
  "@jskit-ai/auth-web/client/views/SecondFactorDialog": "export default globalThis.__deleteAccountTest.SecondFactorDialog;",
  "@jskit-ai/http-runtime/client": "export const signOutAppCredentials = globalThis.__deleteAccountTest.signOutAppCredentials;",
  "@jskit-ai/http-web/client":
    "export const getHttpWebClient = () => ({ request: async (path, options) => { globalThis.__deleteAccountTest.requests.push({ path, options }); return {}; } });",
  "@jskit-ai/shell-web/client/error":
    "export const useShellWebErrorRuntime = () => ({ report: (entry) => globalThis.__deleteAccountTest.reports.push(entry) });",
  "@jskit-ai/shell-web/client/directives/vPending": "export const vPending = { getSSRProps: ({ value }) => ({ 'data-pending': String(value) }) };",
  "@jskit-ai/shell-web/client/ui": "export const useShellUi = () => globalThis.__deleteAccountTest.ui;",
  "../composables/useDeleteAccount.js":
    "export const useDeleteAccount = (options) => { globalThis.__deleteAccountTest.options = options; return globalThis.__deleteAccountTest.state; };"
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

globalThis.__deleteAccountTest = {
  state: null,
  options: null,
  requests: [],
  reports: [],
  reauthorized: [],
  signOutAppCredentials: async () => {},
  // The app's kit: a Button that shows the emphasis and tone it is given.
  ui: { Button: stand("button", ["emphasis", "tone", "type"]) },
  SecondFactorDialog: defineComponent({ props: { open: Boolean }, setup: (props) => () => h("aside", { "data-second-factor": String(props.open) }) })
};

async function render(state, app, props = {}) {
  globalThis.__deleteAccountTest.state = state;
  const DeleteAccountSection = await importView();
  const root = createSSRApp({ render: () => h(DeleteAccountSection, props) });
  for (const [name, component] of Object.entries(app)) root.component(name, component);
  return renderToString(root);
}

const VUETIFY = {
  VBtn: stand("button"),
  VAlert: stand("div"),
  VForm: stand("form"),
  VTextField: stand("input", ["autofocus", "errorMessages", "readonly", "label"])
};

function deletion({ deleting = false, passwordError = "", open = false, confirming = true } = {}) {
  return {
    confirming: ref(confirming),
    password: ref("wrong"),
    deleting: ref(deleting),
    error: ref(""),
    passwordError: ref(passwordError),
    secondFactor: { open: ref(open), verified() {}, cancel() {} },
    start() {},
    cancel() {},
    deleteAccount() {}
  };
}

test("the open form focuses the password field and shows a wrong password beside it", async () => {
  const html = await render(deletion({ passwordError: "That password isn't right." }), VUETIFY);
  assert.match(html, /<input[^>]*data-autofocus[\s>]/u);
  assert.match(html, /<input[^>]*data-errormessages="That password isn&#39;t right\."/u);
});

test("while the account is being deleted Confirm stays focusable, reads Deleting your account…, and the field keeps its value", async () => {
  const html = await render(deletion({ deleting: true }), VUETIFY);
  assert.match(html, /<button[^>]*data-pending="true"[^>]*>\s*Deleting your account…\s*<\/button>/u);
  assert.match(html, /<input[^>]*data-readonly="true"/u);
});

test("the authenticator code dialog follows the step-up's open state", async () => {
  assert.match(await render(deletion({ open: true }), VUETIFY), /data-second-factor="true"/u);
  assert.match(await render(deletion({ open: false }), VUETIFY), /data-second-factor="false"/u);
});

test("the store subscriptions notice shows unless the placement says the app sells none (storeSubscriptions: false)", async () => {
  assert.match(await render(deletion(), VUETIFY), /apps\.apple\.com\/account\/subscriptions/u);
  assert.doesNotMatch(await render(deletion(), VUETIFY, { storeSubscriptions: false }), /subscriptions/u);
});

test("its buttons are the app's kit's: Delete account and the confirmation in the danger tone, Cancel as text", async () => {
  assert.match(await render(deletion({ confirming: false }), VUETIFY), /<button data-tone="danger"[^>]*>\s*Delete account\s*<\/button>/u);
  const html = await render(deletion(), VUETIFY);
  assert.match(html, /<button data-emphasis="high" data-tone="danger" data-type="submit"[^>]*>\s*Delete my account for good\s*<\/button>/u);
  assert.match(html, /<button data-emphasis="low"[^>]*>\s*Cancel\s*<\/button>/u);
});

test("a refusal is emitted to the page as refused, so the page placing the section can answer it", async () => {
  const heard = [];
  await render(deletion(), VUETIFY, { onRefused: (refusal) => heard.push(refusal) });
  const refusal = { status: 409, code: "workspaces.owner.deletionRefused", message: "You own a workspace.", field: "", error: null };
  globalThis.__deleteAccountTest.options.refused(refusal);
  assert.deepEqual(heard, [refusal]);
});

test("the section DELETEs /api/account, asks the phone's sheet for a provider's code, forgets an app's tokens, leaves for / and reports a refusal in the snackbar", async (t) => {
  await render(deletion(), VUETIFY);
  const { options } = globalThis.__deleteAccountTest;
  globalThis.__deleteAccountTest.requests = [];
  globalThis.__deleteAccountTest.reports = [];
  globalThis.__deleteAccountTest.reauthorized = [];

  await options.request({ password: "secret" });
  assert.deepEqual(globalThis.__deleteAccountTest.requests, [{ path: "/api/account", options: { method: "DELETE", body: { password: "secret" } } }]);

  assert.equal(await options.reauthorizeNatively("apple"), "apple-code");
  assert.deepEqual(globalThis.__deleteAccountTest.reauthorized, ["apple"]);
  assert.equal(options.forgetAppCredentials, globalThis.__deleteAccountTest.signOutAppCredentials);

  const assigned = [];
  Object.defineProperty(globalThis, "location", { value: { assign: (url) => assigned.push(url) }, configurable: true });
  t.after(() => delete globalThis.location);
  options.leave();
  assert.deepEqual(assigned, ["/"]);

  options.report("You own a workspace.");
  assert.deepEqual(globalThis.__deleteAccountTest.reports, [{
    source: "users-web.delete-account",
    message: "You own a workspace.",
    intent: "action-feedback",
    severity: "error",
    channel: "snackbar",
    dedupeKey: "users-web.delete-account:You own a workspace.",
    dedupeWindowMs: 3000
  }]);
});
