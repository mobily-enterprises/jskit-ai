import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import test from "node:test";
import { compileScript, parse } from "@vue/compiler-sfc";
import { createSSRApp, defineComponent, h } from "vue";
import { renderToString } from "vue/server-renderer";

// The Default views as an app renders them, each over a composable state the test gives: what the view draws for it,
// its field icons and its states, without a browser. Vuetify's components are stand-ins that show the props a view
// passes them, as attributes.
const VIEWS = new URL("../src/client/views/", import.meta.url).href;
const stub = (source) => `data:text/javascript,${encodeURIComponent(source)}`;
const STUBS = Object.freeze({
  "../composables/useLoginView.js": stub("export const useLoginView = () => globalThis.__authViewTest.state;"),
  "../composables/useResetPasswordView.js": stub("export const useResetPasswordView = () => globalThis.__authViewTest.state;"),
  "../composables/useSignOutView.js": stub("export const useSignOutView = () => globalThis.__authViewTest.state;"),
  "../i18n.js": stub("export const useJskitText = () => ({ t: (key) => key });"),
  "./AuthScreen.vue": stub("export default globalThis.__authViewTest.AuthScreen;"),
  "@jskit-ai/shell-web/client/ui": stub("export const useShellUi = () => globalThis.__authViewTest.ui;"),
  vuetify: stub("export const useDisplay = () => ({ mobile: false });")
});

async function importView(name) {
  const url = `${VIEWS}${name}.vue`;
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (context.parentURL === url && Object.hasOwn(STUBS, specifier)) {
        return { url: STUBS[specifier], shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
    load(loadUrl, context, nextLoad) {
      if (loadUrl !== url) return nextLoad(loadUrl, context);
      const { descriptor } = parse(readFileSync(new URL(loadUrl), "utf8"));
      return { format: "module", shortCircuit: true, source: compileScript(descriptor, { id: name, inlineTemplate: true }).content };
    }
  });
  try {
    return (await import(url)).default;
  } finally {
    hooks.deregister();
  }
}

const wrapper = (tag) => defineComponent({ inheritAttrs: false, setup: (_props, { slots }) => () => h(tag, slots.default?.()) });
globalThis.__authViewTest = {
  state: {},
  AuthScreen: defineComponent({ setup: (_props, { slots }) => () => h("main", slots.default?.({ compact: false })) }),
  ui: {
    Button: wrapper("button"),
    text: {
      title: "text-headline-medium",
      strong: "text-title-small",
      lead: "text-body-large",
      body: "text-body-medium",
      caption: "text-body-small"
    }
  }
};

const STAND_INS = Object.freeze({
  VTextField: defineComponent({
    inheritAttrs: false,
    props: { label: { type: String, default: "" }, prependInnerIcon: { type: String, default: "" } },
    setup: (props) => () => h("field", { label: props.label, icon: props.prependInnerIcon })
  }),
  VAlert: defineComponent({
    inheritAttrs: false,
    props: {
      type: { type: String, default: "" },
      variant: { type: String, default: "" },
      icon: { type: [String, Boolean], default: "" },
      title: { type: String, default: undefined },
      text: { type: String, default: "" }
    },
    setup: (props, { slots }) => () =>
      h("alert", { type: props.type, variant: props.variant, icon: String(props.icon), title: props.title }, props.text || slots.default?.())
  }),
  VProgressLinear: wrapper("progress-linear"),
  VProgressCircular: wrapper("progress-circular")
});

/** The view's HTML over `state`, with `props`. */
async function render(view, state, props = {}) {
  globalThis.__authViewTest.state = state;
  const app = createSSRApp({ render: () => h(view, props) });
  for (const name of ["VCard", "VCardText", "VForm", "VBtn", "VCheckbox", "VIcon", "VAvatar", "VSheet"]) {
    app.component(name, wrapper("div"));
  }
  for (const [name, component] of Object.entries(STAND_INS)) app.component(name, component);
  return renderToString(app);
}

/** Each field the view draws, as `label: icon` ("" for none: server rendering writes an empty attribute bare). */
function fieldIcons(html) {
  const fields = html.matchAll(/<field label="([^"]*)" icon(?:="([^"]*)")?>/gu);
  return Object.fromEntries([...fields].map(([, label, icon = ""]) => [label, icon]));
}

const SIGN_IN = Object.freeze({ isLogin: true, canUsePasswordLogin: true, canRegister: true, canRequestPasswordRecovery: true });
const REGISTER = Object.freeze({ isRegister: true, canUsePasswordLogin: true, canRegister: true });
const FORGOT = Object.freeze({ isForgot: true, canUsePasswordLogin: true, canRequestPasswordRecovery: true });

test("sign in, register and forgot password give every field its leading icon", async () => {
  const DefaultLoginView = await importView("DefaultLoginView");
  assert.deepEqual(fieldIcons(await render(DefaultLoginView, SIGN_IN)), {
    "jskit.auth.login.field.email": "$mail",
    "jskit.auth.login.field.password": "$lock"
  });
  assert.deepEqual(fieldIcons(await render(DefaultLoginView, REGISTER)), {
    "jskit.auth.login.field.email": "$mail",
    "jskit.auth.login.field.password": "$lock",
    "jskit.auth.login.field.confirmPassword": "$lock"
  });
  assert.deepEqual(fieldIcons(await render(DefaultLoginView, FORGOT)), { "jskit.auth.login.field.email": "$mail" });
});

test("the sign-in view's codes have their icons too: one-time code, setup code, and the confirmation's password and code", async () => {
  const DefaultLoginView = await importView("DefaultLoginView");
  assert.deepEqual(fieldIcons(await render(DefaultLoginView, { isOtp: true, canUseOtp: true })), {
    "jskit.auth.login.field.email": "$mail",
    "jskit.auth.login.field.otpCode": "$key"
  });
  assert.deepEqual(fieldIcons(await render(DefaultLoginView, { ...REGISTER, needsFirstAccountSetupCode: true, setupCode: "" })), {
    "jskit.auth.login.field.setupCode": "$key",
    "jskit.auth.login.field.email": "$mail",
    "jskit.auth.login.field.password": "$lock",
    "jskit.auth.login.field.confirmPassword": "$lock"
  });
  assert.deepEqual(
    fieldIcons(await render(DefaultLoginView, { isEmailConfirmationPending: true, canEnterConfirmationCode: true, confirmationCode: "" })),
    { "jskit.auth.login.field.registrationPassword": "$lock", "jskit.auth.login.field.confirmationCode": "$key" }
  );
});

test("an app's fieldIcons change the fields it names and leave the others JSKIT's; an empty icon shows none", async () => {
  const DefaultLoginView = await importView("DefaultLoginView");
  assert.deepEqual(fieldIcons(await render(DefaultLoginView, REGISTER, { fieldIcons: { email: "$person", confirmPassword: "" } })), {
    "jskit.auth.login.field.email": "$person",
    "jskit.auth.login.field.password": "$lock",
    "jskit.auth.login.field.confirmPassword": ""
  });
});

test("the reset view gives New password and Confirm password their icons, and takes fieldIcons", async () => {
  const DefaultResetPasswordView = await importView("DefaultResetPasswordView");
  const ready = { status: "ready", password: "", confirmPassword: "" };
  assert.deepEqual(fieldIcons(await render(DefaultResetPasswordView, ready)), {
    "jskit.auth.resetPassword.newPassword": "$lock",
    "jskit.auth.resetPassword.confirmPassword": "$lock"
  });
  assert.deepEqual(fieldIcons(await render(DefaultResetPasswordView, ready, { fieldIcons: { password: "$key" } })), {
    "jskit.auth.resetPassword.newPassword": "$key",
    "jskit.auth.resetPassword.confirmPassword": "$lock"
  });
});

test("a failed sign-out is one tonal error alert with its icon: what it means is its title, the reason and the advice its text", async () => {
  const DefaultSignOutView = await importView("DefaultSignOutView");
  const failed = { status: "error", errorMessage: "Sign-out service down.", retrySignOut() {}, goToLogin() {} };
  const html = await render(DefaultSignOutView, failed);
  assert.match(
    html,
    /<alert type="error" variant="tonal" icon(?:="[^"]*")? title="jskit\.auth\.signOut\.stillSignedIn">Sign-out service down\. jskit\.auth\.signOut\.tryAgainBeforeLeaving<\/alert>/u
  );
  assert.doesNotMatch(html, /<alert[^>]*icon="false"/u, "the alert keeps its icon");
  // The page's title says the sign-out failed; no line of text outside the banner says anything else.
  assert.match(html, /<h1[^>]*>jskit\.auth\.signOut\.failedTitle<\/h1>/u);
  assert.doesNotMatch(html, /<p[\s>]/u, "no plain line beside the banner");

  const withoutMessage = await render(DefaultSignOutView, { ...failed, errorMessage: "" });
  assert.match(
    withoutMessage,
    /<alert type="error" variant="tonal" icon(?:="[^"]*")? title="jskit\.auth\.signOut\.stillSignedIn">jskit\.auth\.signOut\.failed jskit\.auth\.signOut\.tryAgainBeforeLeaving<\/alert>/u
  );
});

test("signing out shows Material's progress line, not a spinner", async () => {
  const DefaultSignOutView = await importView("DefaultSignOutView");
  const html = await render(DefaultSignOutView, { status: "pending", errorMessage: "", retrySignOut() {}, goToLogin() {} });
  assert.match(html, /<progress-linear>/u);
  assert.match(html, /<h1[^>]*>jskit\.auth\.signOut\.title<\/h1>/u);
  assert.doesNotMatch(html, /<progress-circular>/u);
  assert.doesNotMatch(html, /<alert/u);
});
