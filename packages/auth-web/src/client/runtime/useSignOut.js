import { runAuthSignOutFlow } from "@jskit-ai/auth-core/client/signOutFlow";
import { AUTH_PATHS } from "@jskit-ai/auth-core/shared/authPaths";
import { signOutAppCredentials } from "@jskit-ai/http-runtime/client";
import { authHttpRequest, clearAuthCsrfTokenCache } from "./authHttpClient.js";
import { useRequiredAuthGuardRuntime } from "./inject.js";
import { normalizeAuthReturnToPath } from "../lib/returnToPath.js";
import { useJskitText } from "../i18n.js";

const SIGN_OUT_ENDPOINT = AUTH_PATHS.LOGOUT;
// readable-check: allow module-state - shared resource: the page's one sign-out runs the steps every package added
const signOutSteps = new Set();

/**
 * Adds a step every sign-out runs first, while the session still holds, such as forgetting this device's notifications
 * so the next person on it gets none of them. A step that fails stops the sign-out, which says so and offers to try
 * again. Returns the function that removes it.
 * @param {() => Promise<unknown>} step
 */
function addSignOutStep(step) {
  signOutSteps.add(step);
  return () => {
    signOutSteps.delete(step);
  };
}
const SESSION_ENDPOINT = AUTH_PATHS.SESSION;

async function readSessionState() {
  try {
    const payload = await authHttpRequest(SESSION_ENDPOINT, { method: "GET" });
    return payload && typeof payload === "object" ? payload : {};
  } catch {
    return {};
  }
}

async function waitForSignedOutState({ attempts = 4, delayMs = 120 } = {}) {
  for (let index = 0; index < attempts; index += 1) {
    const session = await readSessionState();
    if (!session?.authenticated) {
      return true;
    }

    if (index < attempts - 1) {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }

  return false;
}

function createHttpLogoutApi() {
  async function logout() {
    for (const step of [...signOutSteps]) await step();
    // Inside an app its session is revoked on the server, then forgotten; on the web this does nothing.
    await signOutAppCredentials();
    const initialSession = await readSessionState();
    const wasAuthenticated = Boolean(initialSession?.authenticated);
    await authHttpRequest(SIGN_OUT_ENDPOINT, { method: "POST" });

    const signedOut = await waitForSignedOutState();
    if (signedOut) {
      return;
    }

    if (!wasAuthenticated) {
      return;
    }

    throw new Error(useJskitText().t("jskit.auth.signOut.serverSessionActive"));
  }

  return Object.freeze({
    logout
  });
}

/** @param {{ authGuardRuntime: import("../types.js").AuthGuardRuntime }} options */
async function performSignOutRequest({ authGuardRuntime }) {
  await runAuthSignOutFlow({
    authApi: createHttpLogoutApi(),
    clearCsrfTokenCache: clearAuthCsrfTokenCache
  });

  const guardState = await authGuardRuntime.refresh();
  if (guardState?.authenticated) {
    throw new Error(useJskitText().t("jskit.auth.signOut.sessionStillActive"));
  }

  return guardState;
}

function noReturnToPath() {
  return "";
}

/**
 * The sign-out a button runs: it signs out, then goes to sign-in with the page to come back to. One that fails (a
 * sign-out step, the request, or a session that still holds) rejects with the reason and goes nowhere.
 * @param {{
 *   currentSurface?: import("vue").Ref<string>,
 *   goToEntry: (target: { resolvedRoute: string }) => unknown,
 *   authGuardRuntime: import("../types.js").AuthGuardRuntime,
 *   returnTo?: string,
 *   resolveReturnToPath?: () => string
 * }} options
 */
function createSignOutAction({ currentSurface, goToEntry, authGuardRuntime, returnTo = "", resolveReturnToPath = noReturnToPath }) {
  return async function signOut() {
    const resolvedByCallback = normalizeAuthReturnToPath(resolveReturnToPath(), "");
    const resolvedByOption = normalizeAuthReturnToPath(returnTo, "");
    const resolvedByCurrentSurface = normalizeAuthReturnToPath(currentSurface?.value, "");
    const resolvedReturnToPath = resolvedByCallback || resolvedByOption || resolvedByCurrentSurface || "/";
    const redirectParams = new URLSearchParams({
      returnTo: resolvedReturnToPath
    });
    const redirectRoute = `/auth/login?${redirectParams.toString()}`;

    await performSignOutRequest({
      authGuardRuntime
    });
    await goToEntry({ resolvedRoute: redirectRoute });
  };
}

/**
 * @param {{
 *   currentSurface?: import("vue").Ref<string>,
 *   goToEntry: (target: { resolvedRoute: string }) => unknown,
 *   authGuardRuntime?: import("../types.js").AuthGuardRuntime,
 *   returnTo?: string,
 *   resolveReturnToPath?: () => string
 * }} options
 */
function useSignOut({ currentSurface, goToEntry, authGuardRuntime = useRequiredAuthGuardRuntime(), returnTo, resolveReturnToPath }) {
  return {
    signOut: createSignOutAction({
      currentSurface,
      goToEntry,
      authGuardRuntime,
      returnTo,
      resolveReturnToPath
    })
  };
}

export { addSignOutStep, useSignOut, createSignOutAction, performSignOutRequest };
