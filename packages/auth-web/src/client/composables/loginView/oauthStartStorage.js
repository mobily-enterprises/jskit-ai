import { pageSessionStorage } from "../../browser.js";

// The provider sign-in this tab started, kept for the page the provider sends it back to: a provider with one fixed
// redirect address (the local provider's /auth/login) returns no returnTo or invitation, and a cancelled or failed
// sign-in is not told the server's, and whether the person ticked "Remember me on this device" before leaving. Session
// storage keeps it to this tab; it holds no secret, only where to go.
const OAUTH_START_KEY = "jskit.auth-web.oauth-start";

/**
 * Kept in this tab's storage; where the browser refuses it (blocked site data, a private window) the sign-in works as
 * before, without the way back.
 * @param {{ provider: string, returnTo: string, invitationToken?: string, remember?: boolean }} start
 */
function rememberOAuthStart({ provider, returnTo, invitationToken = "", remember = false }) {
  try {
    pageSessionStorage()?.setItem(OAUTH_START_KEY, JSON.stringify({ provider, returnTo, invitationToken, remember: remember === true }));
  } catch {
    // Nothing kept: the browser refuses its storage.
  }
}

/**
 * The sign-in this tab started, or null.
 * @returns {{ provider: string, returnTo: string, invitationToken: string, remember: boolean } | null}
 */
function readOAuthStart() {
  try {
    const stored = JSON.parse(pageSessionStorage()?.getItem(OAUTH_START_KEY) || "null");
    if (!stored || typeof stored !== "object" || typeof stored.provider !== "string" || !stored.provider) {
      return null;
    }
    return {
      provider: stored.provider,
      returnTo: typeof stored.returnTo === "string" ? stored.returnTo : "",
      invitationToken: typeof stored.invitationToken === "string" ? stored.invitationToken : "",
      remember: stored.remember === true
    };
  } catch {
    return null;
  }
}

function forgetOAuthStart() {
  try {
    pageSessionStorage()?.removeItem(OAUTH_START_KEY);
  } catch {
    // Nothing to forget.
  }
}

export { OAUTH_START_KEY, forgetOAuthStart, readOAuthStart, rememberOAuthStart };
