import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import test from "node:test";
import { compileScript, parse } from "@vue/compiler-sfc";
import { createSSRApp, defineComponent, h, ref } from "vue";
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

/** The view's HTML over `state`, with `props`. Each value is a ref, as the composables return them, and a key the
 * state leaves out an empty one; functions stay. */
async function render(view, state, props = {}) {
  const refs = Object.fromEntries(
    Object.entries(state).map(([key, value]) => [key, typeof value === "function" ? value : ref(value)])
  );
  globalThis.__authViewTest.state = new Proxy(refs, { get: (target, key) => (key in target ? target[key] : ref(undefined)) });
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
  assert.deepEqual(fieldIcons(await render(DefaultLoginView, waitingScreen("code"))), { "jskit.auth.login.field.confirmationCode": "$key" });
  assert.deepEqual(fieldIcons(await render(DefaultLoginView, waitingScreen("password"))), { "jskit.auth.login.field.password": "$lock" });
});

/** The confirm-your-email mode at `step`, its sentence in the header. */
function waitingScreen(step) {
  return {
    isEmailConfirmationPending: true,
    confirmationStep: step,
    authTitle: "jskit.auth.login.title.checkEmail",
    authSubtitle: "the one sentence",
    canResendEmailConfirmation: true,
    confirmationCode: "",
    confirmationFieldError: "",
    confirmationDevCode: "",
    pendingEmailConfirmationAddress: "sam@example.com",
    signedInEmail: "ada@example.com",
    password: ""
  };
}

/** The text of each button the view draws, in order. */
function buttonTexts(html) {
  return [...html.matchAll(/<button[^>]*>([\s\S]*?)<\/button>/gu)].map(([, text]) => text.replace(/<!--[\s\S]*?-->/gu, "").trim());
}

test("the waiting screen is one sentence, one code field, one Confirm, and two quiet ways out", async () => {
  const DefaultLoginView = await importView("DefaultLoginView");
  const html = await render(DefaultLoginView, waitingScreen("code"));
  assert.equal((html.match(/the one sentence/gu) || []).length, 1);
  assert.deepEqual(Object.keys(fieldIcons(html)), ["jskit.auth.login.field.confirmationCode"]);
  assert.deepEqual(buttonTexts(html), [
    "jskit.auth.login.confirmEmail.confirm",
    "jskit.auth.login.confirmEmail.resend",
    "jskit.auth.login.confirmEmail.differentEmail"
  ]);
});

test("each confirmation step offers one way on: a used link Sign in, an expired one Send a new one, another account the choice", async () => {
  const DefaultLoginView = await importView("DefaultLoginView");
  const steps = {
    expired: ["jskit.auth.login.confirmEmail.resend", "jskit.auth.login.confirmEmail.differentEmail"],
    confirmed: ["jskit.auth.login.confirmEmail.continue"],
    "same-account": ["jskit.auth.login.confirmEmail.continue"],
    "link-used": ["jskit.auth.login.backToSignIn"],
    "link-expired": ["jskit.auth.login.confirmEmail.sendNewLink"],
    "link-resent": [],
    checking: [],
    password: ["jskit.auth.login.confirmEmail.confirm"],
    "other-account": ["jskit.auth.login.confirmEmail.confirmAs", "jskit.auth.login.confirmEmail.stayAs"]
  };
  for (const [step, buttons] of Object.entries(steps)) {
    const html = await render(DefaultLoginView, waitingScreen(step));
    assert.deepEqual(buttonTexts(html), buttons, step);
    assert.equal(Object.keys(fieldIcons(html)).length, step === "password" ? 1 : 0, step);
  }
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

/** Each `h1` the view draws, as `{ classes, text }`. */
function headings(html) {
  return [...html.matchAll(/<h1 class="([^"]*)">([^<]*)<\/h1>/gu)].map(([, classes, text]) => ({ classes: classes.split(" "), text }));
}

/** The classes of the element with `className`. */
function classesOf(html, className) {
  const found = html.match(new RegExp(`class="([^"]*\\b${className}\\b[^"]*)"`, "u"));
  return found ? found[1].split(" ") : null;
}

test("the sign-in title shows by default; titleVisibility hidden keeps it the page's one h1, read but not seen", async () => {
  const DefaultLoginView = await importView("DefaultLoginView");
  const titled = { ...SIGN_IN, authTitle: "jskit.auth.login.title.signIn", authSubtitle: "" };

  const shown = await render(DefaultLoginView, titled);
  assert.deepEqual(headings(shown).map(({ text }) => text), ["jskit.auth.login.title.signIn"]);
  assert.ok(!headings(shown)[0].classes.includes("d-sr-only"), "visible by default");
  assert.ok(classesOf(shown, "auth-header").includes("mb-5"));

  const hidden = await render(DefaultLoginView, titled, { titleVisibility: "hidden" });
  assert.deepEqual(headings(hidden).map(({ text }) => text), ["jskit.auth.login.title.signIn"]);
  assert.ok(headings(hidden)[0].classes.includes("d-sr-only"), "visually hidden");
  // Nothing visible is left in the header, so it leaves no gap above the switch.
  assert.ok(!classesOf(hidden, "auth-header").includes("mb-5"));

  // A subtitle still shows, spaced from the form as before.
  const withSubtitle = await render(DefaultLoginView, { ...titled, authSubtitle: "the one sentence" }, { titleVisibility: "hidden" });
  assert.ok(headings(withSubtitle)[0].classes.includes("d-sr-only"));
  assert.ok(classesOf(withSubtitle, "auth-header").includes("mb-5"));
  assert.match(withSubtitle, /the one sentence/u);

  assert.equal(DefaultLoginView.props.titleVisibility.default, "visible");
  assert.equal(DefaultLoginView.props.titleVisibility.validator("hidden"), true);
  assert.equal(DefaultLoginView.props.titleVisibility.validator("none"), false);
});

test("the reset view's title shows by default; titleVisibility hidden keeps it the page's one h1, read but not seen", async () => {
  const DefaultResetPasswordView = await importView("DefaultResetPasswordView");
  const ready = { status: "ready", password: "", confirmPassword: "" };
  const done = { status: "done", password: "", confirmPassword: "" };

  const shown = await render(DefaultResetPasswordView, ready);
  assert.deepEqual(headings(shown).map(({ text }) => text), ["jskit.auth.resetPassword.title"]);
  assert.ok(!headings(shown)[0].classes.includes("d-sr-only"), "visible by default");
  assert.ok(classesOf(shown, "reset-header").includes("mb-5"));

  const hidden = await render(DefaultResetPasswordView, ready, { titleVisibility: "hidden" });
  assert.deepEqual(headings(hidden).map(({ text }) => text), ["jskit.auth.resetPassword.title"]);
  assert.ok(headings(hidden)[0].classes.includes("d-sr-only"), "visually hidden");
  // The subtitle is the header's first visible line: no space above it for the title, and still spaced from the form.
  assert.match(hidden, /<p class="on-surface-variant mb-0 text-body-medium">\s*jskit\.auth\.resetPassword\.subtitle/u);
  assert.ok(classesOf(hidden, "reset-header").includes("mb-5"));

  // Without the subtitle nothing visible is left in the header, so it leaves no gap.
  const hiddenDone = await render(DefaultResetPasswordView, done, { titleVisibility: "hidden" });
  assert.equal(headings(hiddenDone).length, 1);
  assert.ok(!classesOf(hiddenDone, "reset-header").includes("mb-5"));

  assert.equal(DefaultResetPasswordView.props.titleVisibility.default, "visible");
  assert.equal(DefaultResetPasswordView.props.titleVisibility.validator("visible"), true);
  assert.equal(DefaultResetPasswordView.props.titleVisibility.validator(true), false);
});

test("titleVisibility hidden-with-switch hides the sign-in title only while the Sign in and Create account switch shows", async () => {
  const DefaultLoginView = await importView("DefaultLoginView");
  const DefaultResetPasswordView = await importView("DefaultResetPasswordView");
  const props = { titleVisibility: "hidden-with-switch" };

  // Sign in with registration on: the switch's selected segment names the mode, so the title is read but not seen.
  const withSwitch = await render(DefaultLoginView, { ...SIGN_IN, authTitle: "jskit.auth.login.title.signIn" }, props);
  assert.match(withSwitch, /data-testid="auth-mode-switch"/u);
  assert.deepEqual(headings(withSwitch).map(({ text }) => text), ["jskit.auth.login.title.signIn"]);
  assert.ok(headings(withSwitch)[0].classes.includes("d-sr-only"), "hidden while the switch shows");
  assert.ok(!classesOf(withSwitch, "auth-header").includes("mb-5"));

  // No switch (registration off, forgot password, a one-time code, confirm your email, a remembered account): the title shows.
  const withoutSwitch = [
    { ...SIGN_IN, canRegister: false },
    FORGOT,
    { isOtp: true, canUseOtp: true, canRegister: true },
    waitingScreen("code"),
    { ...SIGN_IN, showRememberedAccount: true }
  ];
  for (const state of withoutSwitch) {
    const html = await render(DefaultLoginView, { authTitle: "the title", ...state }, props);
    assert.doesNotMatch(html, /data-testid="auth-mode-switch"/u);
    assert.equal(headings(html).length, 1);
    assert.ok(!headings(html)[0].classes.includes("d-sr-only"), "visible without the switch");
    assert.ok(classesOf(html, "auth-header").includes("mb-5"));
  }

  assert.equal(DefaultLoginView.props.titleVisibility.validator("hidden-with-switch"), true);
  // The reset view has no switch, so it takes only visible and hidden.
  assert.equal(DefaultResetPasswordView.props.titleVisibility.validator("hidden-with-switch"), false);
});
