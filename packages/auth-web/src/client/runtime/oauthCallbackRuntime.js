import { authLoginOAuthCompleteCommand } from "@jskit-ai/auth-core/shared/commands/authLoginOAuthCompleteCommand";
import {
  OAUTH_QUERY_PARAM_PROVIDER,
  OAUTH_QUERY_PARAM_RETURN_TO
} from "@jskit-ai/auth-core/shared/oauthCallbackParams";
import { AUTH_PATHS } from "@jskit-ai/auth-core/shared/authPaths";
import { normalizeAuthReturnToPath } from "../lib/returnToPath.js";
import { authHttpRequest } from "./authHttpClient.js";
import {
  isOAuthCallback,
  readAuthCallbackParam,
  readAuthCallbackUrlParams
} from "./authCallbackUrlParams.js";
import { ensureCommandSectionValid } from "../composables/loginView/validationHelpers.js";
import { inactiveSessionMessage } from "./inactiveSessionMessage.js";
import { pageLocation } from "../browser.js";
import { useJskitText } from "../i18n.js";

/** The session of a callback completed without reading it back. */
async function noRefreshedSession() {
  return null;
}

// How long completing a provider's sign-in may take, the server's exchange with the provider and the session read
// together, before the page says so and offers to start again; without it a provider or network that never answers
// left the sign-in page loading for ever.
const OAUTH_COMPLETE_TIMEOUT_MS = 20_000;

class OAuthCompleteTimeout extends Error {}

/**
 * Runs `work(signal)`, aborting its signal and rejecting with OAuthCompleteTimeout once `timeoutMs` has passed.
 * @template T
 * @param {number} timeoutMs
 * @param {(signal: AbortSignal) => Promise<T>} work
 * @returns {Promise<T>}
 */
async function withinTimeLimit(timeoutMs, work) {
  const controller = new AbortController();
  let timer;
  const expired = new Promise((_resolve, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new OAuthCompleteTimeout());
    }, timeoutMs);
  });
  try {
    return await Promise.race([work(controller.signal), expired]);
  } finally {
    clearTimeout(timer);
  }
}

// The params of a sign-in error the server explained by redirect (error_params).
function readErrorParams(value = "") {
  try {
    const params = JSON.parse(value || "{}");
    return params && typeof params === "object" && !Array.isArray(params) ? params : {};
  } catch {
    return {};
  }
}

function readOAuthCallbackParamsFromUrl(url = "") {
  const callbackUrlParams = readAuthCallbackUrlParams(url);
  if (!isOAuthCallback(callbackUrlParams)) {
    return null;
  }

  const { searchParams } = callbackUrlParams;
  const code = readAuthCallbackParam(callbackUrlParams, "code");
  const state = readAuthCallbackParam(callbackUrlParams, "state");
  const iss = readAuthCallbackParam(callbackUrlParams, "iss");
  // Sign in with Apple's first-sign-in name, which its form_post carries on once.
  const user = readAuthCallbackParam(callbackUrlParams, "user");
  const accessToken = readAuthCallbackParam(callbackUrlParams, "access_token");
  const refreshToken = readAuthCallbackParam(callbackUrlParams, "refresh_token");
  const errorCode = String(
    readAuthCallbackParam(callbackUrlParams, "error") ||
      readAuthCallbackParam(callbackUrlParams, "errorCode")
  ).trim();
  const errorDescription = String(
    readAuthCallbackParam(callbackUrlParams, "error_description") ||
      readAuthCallbackParam(callbackUrlParams, "errorDescription")
  ).trim();
  // The description's code and params, sent when the app's server explained the
  // error. A provider's own error_code is translated only if its English matches.
  const errorDescriptionCode = String(readAuthCallbackParam(callbackUrlParams, "error_code")).trim();
  const errorDescriptionParams = readErrorParams(readAuthCallbackParam(callbackUrlParams, "error_params"));
  const hasSessionPair = Boolean(accessToken && refreshToken);

  return Object.freeze({
    code,
    state,
    iss,
    user,
    accessToken,
    refreshToken,
    hasSessionPair,
    errorCode,
    errorDescription,
    errorDescriptionCode,
    errorDescriptionParams,
    provider: String(searchParams.get(OAUTH_QUERY_PARAM_PROVIDER) || "").trim().toLowerCase(),
    returnTo: String(searchParams.get(OAUTH_QUERY_PARAM_RETURN_TO) || "").trim()
  });
}

/**
 * @param {{ callbackParams?: object | null, provider?: string, hasSessionPair?: boolean, attempt?: string }} [options]
 *   `attempt` is the key an app holds for its sign-in, instead of the browser's attempt cookie.
 */
function buildOAuthCompletePayload({ callbackParams = null, provider = "", hasSessionPair = false, attempt = "" } = {}) {
  const payload = {};
  if (provider) {
    payload.provider = provider;
  }
  if (callbackParams?.code) {
    payload.code = callbackParams.code;
  }
  if (callbackParams?.state) {
    payload.state = callbackParams.state;
  }
  if (callbackParams?.iss) {
    payload.iss = callbackParams.iss;
  }
  if (callbackParams?.user) {
    payload.user = callbackParams.user;
  }
  if (attempt) {
    payload.attempt = attempt;
  }
  if (hasSessionPair) {
    payload.accessToken = callbackParams?.accessToken;
    payload.refreshToken = callbackParams?.refreshToken;
  }
  return payload;
}

async function completeOAuthCallbackFromUrl({
  url = "",
  fallbackReturnTo = "/",
  allowedReturnToOrigins = [],
  defaultProvider = "",
  request = authHttpRequest,
  refreshSession = noRefreshedSession,
  timeoutMs = OAUTH_COMPLETE_TIMEOUT_MS,
  attempt = ""
} = {}) {
  const callbackParams = readOAuthCallbackParamsFromUrl(url);
  if (!callbackParams) {
    return Object.freeze({
      handled: false,
      completed: false,
      returnTo: normalizeAuthReturnToPath("", fallbackReturnTo, {
        allowedOrigins: allowedReturnToOrigins
      })
    });
  }

  const returnTo = normalizeAuthReturnToPath(callbackParams.returnTo, fallbackReturnTo, {
    allowedOrigins: allowedReturnToOrigins
  });
  const provider = String(callbackParams.provider || defaultProvider || "")
    .trim()
    .toLowerCase();
  const oauthError = callbackParams.errorCode;
  const hasSessionPair = callbackParams.hasSessionPair === true;
  const { serverMessage, t } = useJskitText();

  if (oauthError) {
    return Object.freeze({
      handled: true,
      completed: false,
      returnTo,
      errorMessage: serverMessage({
        code: callbackParams.errorDescriptionCode,
        params: callbackParams.errorDescriptionParams,
        message: callbackParams.errorDescription
      }, oauthError),
      callbackParams
    });
  }

  if (!provider && !hasSessionPair) {
    return Object.freeze({
      handled: true,
      completed: false,
      returnTo,
      errorMessage: t("jskit.auth.oauth.providerMissing"),
      callbackParams
    });
  }

  try {
    const payload = buildOAuthCompletePayload({
      callbackParams,
      provider,
      hasSessionPair,
      attempt
    });
    ensureCommandSectionValid(
      authLoginOAuthCompleteCommand,
      "body",
      payload,
      t("jskit.auth.oauth.invalidCallback")
    );

    const { oauthResult, session } = await withinTimeLimit(timeoutMs, async (signal) => {
      const completed = await request(AUTH_PATHS.OAUTH_COMPLETE, { method: "POST", body: payload, signal });
      return { oauthResult: completed, session: await refreshSession() };
    });
    if (!session?.authenticated) {
      throw new Error(inactiveSessionMessage(session));
    }

    return Object.freeze({
      handled: true,
      completed: true,
      // A provider with one fixed redirect address returns the requested page itself.
      returnTo: oauthResult?.returnTo && !callbackParams.returnTo
        ? normalizeAuthReturnToPath(oauthResult.returnTo, fallbackReturnTo, { allowedOrigins: allowedReturnToOrigins })
        : returnTo,
      callbackParams,
      oauthResult,
      session
    });
  } catch (error) {
    const timedOut = error instanceof OAuthCompleteTimeout;
    return Object.freeze({
      handled: true,
      completed: false,
      // The sign-in took too long: the page offers to start it again with the same provider.
      timedOut,
      provider,
      returnTo,
      callbackParams,
      errorMessage: timedOut
        ? t("jskit.auth.login.error.oauthCompleteTimedOut")
        : serverMessage(error, t("jskit.auth.login.error.oauthCompleteFailed"))
    });
  }
}

async function completeOAuthCallbackFromCurrentLocation(options = {}) {
  return completeOAuthCallbackFromUrl({
    ...options,
    url: pageLocation()?.href
  });
}

export {
  OAUTH_COMPLETE_TIMEOUT_MS,
  completeOAuthCallbackFromCurrentLocation,
  completeOAuthCallbackFromUrl,
  readOAuthCallbackParamsFromUrl
};
