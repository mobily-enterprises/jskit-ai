import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import test from "node:test";
import { compileScript, parse } from "@vue/compiler-sfc";
import { createSSRApp, h } from "vue";
import { renderToString } from "vue/server-renderer";

// The own-design-sign-in pattern's LoginView, which apps copy, over a composable state the test gives: what it draws
// for each mode, without a browser. ownDesignSignIn.browser.test.js drives it in a real page.
const VIEW = new URL("../patterns/own-design-sign-in/example/src/views/auth/LoginView.vue", import.meta.url).href;
const stub = (source) => `data:text/javascript,${encodeURIComponent(source)}`;
const STUBS = Object.freeze({
  "@jskit-ai/kernel/client": stub("export const useJskitText = () => ({ t: (key) => key });"),
  "@jskit-ai/auth-web/client/composables/useLoginView": stub("export const useLoginView = () => globalThis.__ownDesignViewTest.state;"),
  "@/components/AppBrand.vue": stub("export default { render: () => null };")
});

async function importView() {
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (context.parentURL === VIEW && Object.hasOwn(STUBS, specifier)) {
        return { url: STUBS[specifier], shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
    load(loadUrl, context, nextLoad) {
      if (loadUrl !== VIEW) return nextLoad(loadUrl, context);
      const { descriptor } = parse(readFileSync(new URL(loadUrl), "utf8"));
      return { format: "module", shortCircuit: true, source: compileScript(descriptor, { id: "own-design-login", inlineTemplate: true }).content };
    }
  });
  try {
    return (await import(VIEW)).default;
  } finally {
    hooks.deregister();
  }
}

const BASE = Object.freeze({
  oauthProviders: [{ id: "google", label: "Google" }],
  oauthProviderButtonLabel: (provider) => `Continue with ${provider.label}`,
  emailErrorMessages: [],
  passwordErrorMessages: [],
  confirmPasswordErrorMessages: [],
  otpCodeErrorMessages: []
});

/** The view's HTML over `state`. */
async function render(state) {
  const view = await importView();
  globalThis.__ownDesignViewTest = { state: { ...BASE, ...state } };
  return renderToString(createSSRApp({ render: () => h(view) }));
}

const REMEMBER = "jskit.auth.login.rememberedAccount.rememberDevice";
const REMEMBER_HINT = "jskit.auth.login.rememberedAccount.rememberDeviceHint";

test("the own-design sign-in view offers \"Remember me on this device\" with its hint on sign in, one-time code, Create account and a provider-only sign-in", async () => {
  for (const state of [
    { isLogin: true, canUsePasswordLogin: true, canUseOAuth: true },
    { isOtp: true, canUseOtp: true },
    { isRegister: true, canRegister: true, canUseOAuth: true },
    { isLogin: true, canUsePasswordLogin: false, canUseOAuth: true }
  ]) {
    const html = await render(state);
    assert.match(html, /<input[^>]*type="checkbox"/u, JSON.stringify(state));
    assert.ok(html.includes(REMEMBER), JSON.stringify(state));
    assert.ok(html.includes(REMEMBER_HINT), JSON.stringify(state));
  }
  assert.equal((await render({ isForgot: true, canRequestPasswordRecovery: true })).includes(REMEMBER), false);
});

test("the own-design remembered account's card offers Forget beside Use another account", async () => {
  const html = await render({
    isLogin: true,
    canUsePasswordLogin: true,
    showRememberedAccount: true,
    rememberedAccountDisplayName: "Ada Lovelace",
    rememberedAccountMaskedEmail: "a***@example.com",
    rememberedAccountSwitchLabel: "Use another account"
  });
  assert.ok(html.includes("Use another account"));
  assert.ok(html.includes("jskit.auth.login.rememberedAccount.forget"));
});

test("the own-design confirmation code field asks for a text keyboard in capitals, as the code has letters and digits", async () => {
  const html = await render({ isEmailConfirmationPending: true, confirmationStep: "code", confirmationCode: "" });
  const field = html.match(/<input[^>]*autocomplete="one-time-code"[^>]*>/u)?.[0] || "";
  assert.match(field, /inputmode="text"/u);
  assert.match(field, /autocapitalize="characters"/u);
});

// The brand an app copies with the pattern: an app without Vuetify has neither Vuetify's theme variables nor
// Material's type classes, so the mark and name are drawn only in the app's tokens (src/theme/tokens.css).
test("the own-design brand draws its mark and name in the app's tokens, never Vuetify's theme or Material's type", () => {
  const example = new URL("../patterns/own-design-sign-in/example/src/", import.meta.url);
  const { descriptor } = parse(readFileSync(new URL("components/AppBrand.vue", example), "utf8"));
  const tokens = readFileSync(new URL("theme/tokens.css", example), "utf8");
  const used = descriptor.styles.flatMap(({ content }) => [...content.matchAll(/var\((--[\w-]+)/gu)].map(([, name]) => name));
  assert.ok(used.includes("--ds-accent"), "the mark's tile is the app's accent");
  for (const name of used) {
    assert.ok(tokens.includes(`${name}:`), `${name} is one of the app's tokens`);
  }
  assert.doesNotMatch(descriptor.template.content, /\btext-(?:display|headline|title|body|label)-/u);
});
