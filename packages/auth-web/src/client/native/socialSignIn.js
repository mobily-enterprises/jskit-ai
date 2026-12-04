import { AUTH_PATHS } from "@jskit-ai/auth-core/shared/authPaths";
import { createTextError } from "@jskit-ai/kernel/client/i18n";
import "../i18n.js";

// Sign in with Apple and Google from the phone's own sheet, through @capgo/capacitor-social-login, which JSKIT reaches
// through Capacitor's bridge as "SocialLogin". The sheet only collects an identity token; the server checks it against
// a nonce it issued for this sign-in and decides who signed in.

const SOCIAL_LOGIN = "SocialLogin";
const NATIVE_PROVIDERS = Object.freeze(["apple", "google"]);

/**
 * The part of @capgo/capacitor-social-login the interface calls.
 * @typedef {object} SocialLoginPlugin
 * @property {(options: object) => Promise<void>} initialize
 * @property {(options: { provider: string, options: object }) => Promise<{ result: { idToken: string | null, profile?: { givenName?: string | null, familyName?: string | null } } }>} login
 */

/**
 * @param {{ plugin: SocialLoginPlugin | null, settings: object }} options `plugin` is the app's SocialLogin, or null
 *   when it has not installed it; `settings` are its initialize options (config.mobile.auth.socialLogin).
 */
function createSocialSignIn({ plugin, settings }) {
  let initialized = null;

  /** Initializes the plugin once; a failed initialization is tried again next time. */
  function initialize() {
    initialized ??= plugin.initialize(settings).catch((error) => {
      initialized = null;
      throw error;
    });
    return initialized;
  }

  /**
   * Whether the phone's own sheet signs this provider in: the plugin is installed and config.mobile.auth.socialLogin
   * has the provider's settings. One without them signs in through the system browser, as every other provider does.
   */
  function supports(provider) {
    return plugin !== null && NATIVE_PROVIDERS.includes(provider) && Boolean(settings?.[provider]);
  }

  /**
   * The identity token the sheet gives for this nonce, and the name Apple shares on the first sign-in.
   * @param {string} provider
   * @param {string} nonce
   */
  async function collect(provider, nonce) {
    await initialize();
    const options = provider === "apple" ? { nonce, scopes: ["name", "email"] } : { nonce };
    const { result } = await plugin.login({ provider, options });
    const name = [result.profile?.givenName, result.profile?.familyName].filter(Boolean).join(" ").trim();
    return { idToken: String(result.idToken || ""), name };
  }

  /**
   * A fresh authorization code from the sheet, for the server to exchange once: deleting an account linked to Apple
   * revokes it at Apple with one. "" when the sheet gives none.
   * @param {string} provider
   */
  async function authorizationCode(provider) {
    await initialize();
    const { result } = await plugin.login({ provider, options: provider === "apple" ? { scopes: [] } : {} });
    return String(result.authorizationCode || "");
  }

  return Object.freeze({
    supports,
    collect,
    authorizationCode
  });
}

/** An app without the plugin, or a web page: no provider signs in from a sheet. */
const NO_SOCIAL_SIGN_IN = Object.freeze({
  supports() {
    return false;
  },
  async collect() {
    return { idToken: "", name: "" };
  },
  async authorizationCode() {
    return "";
  }
});

/**
 * Signs in from the phone's own Apple or Google sheet when it can: a nonce from the server, the sheet's identity
 * token, then the server's sign-in, whose app tokens the page's app credentials keep.
 * @param {{ provider: string, socialSignIn: ReturnType<typeof createSocialSignIn>, request: (path: string, options: object) => Promise<any> }} options
 * @returns {Promise<boolean>} False when this provider does not sign in from a sheet here.
 */
async function signInWithNativeSheet({ provider, socialSignIn, request }) {
  if (!socialSignIn.supports(provider)) {
    return false;
  }
  const { nonce } = await request(AUTH_PATHS.APP_NATIVE_SIGN_IN_NONCE, { method: "POST" });
  // A sheet the person closed, or one that failed, rejects with the plugin's own text, which the person never sees.
  const { idToken, name } = await socialSignIn.collect(provider, nonce).catch(() => {
    throw createTextError("jskit.auth.login.error.nativeSheetUnfinished");
  });
  await request(AUTH_PATHS.APP_NATIVE_SIGN_IN, { method: "POST", body: { provider, idToken, nonce, ...(name ? { name } : {}) } });
  return true;
}

export { NO_SOCIAL_SIGN_IN, SOCIAL_LOGIN, createSocialSignIn, signInWithNativeSheet };
