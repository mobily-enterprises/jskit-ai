import {
  resolveAllowedOriginsFromPlacementContext,
  resolveSurfaceNavigationTargetFromPlacementContext
} from "@jskit-ai/shell-web/client/placement";

import { getClientAppConfig } from "@jskit-ai/kernel/client";
import { AUTH_PATHS } from "@jskit-ai/auth-core/shared/authPaths";
import { NO_SOCIAL_SIGN_IN, SOCIAL_LOGIN, createSocialSignIn, signInWithNativeSheet } from "../native/socialSignIn.js";
import { authHttpRequest } from "./authHttpClient.js";
import { createAuthGuardRuntime } from "./authGuardRuntime.js";
import { completeOAuthCallbackFromUrl } from "./oauthCallbackRuntime.js";
import { createPopupOAuthLaunchClient } from "./popupOAuthLaunchClient.js";
import {
  AUTH_GUARD_RUNTIME_INJECTION_KEY,
  AUTH_OAUTH_LAUNCH_CLIENT_INJECTION_KEY
} from "./inject.js";
import { useAuthStore } from "../stores/useAuthStore.js";

function releaseNothing() {}

/**
 * The realtime side of an application without `client.realtime`: no events, and no reconnect to prepare.
 * @type {import("../types.js").AuthRealtime}
 */
const NO_AUTH_REALTIME = Object.freeze({
  socket: Object.freeze({
    on() {},
    off() {}
  }),
  setBeforeReconnect() {
    return releaseNothing;
  },
  setHandshakeAuth() {
    return releaseNothing;
  }
});

/**
 * Inside an app the realtime socket carries no cookies, so each of its connections signs in with a fresh ticket
 * (purpose "socket"); signed out there is none, and the socket connects signed out.
 */
async function socketTicketAuth() {
  try {
    const { ticket } = await authHttpRequest(AUTH_PATHS.SESSION_TICKET, { method: "POST", body: { purpose: "socket" } });
    return { ticket };
  } catch {
    return {};
  }
}

function noHeldAttempt() {
  return "";
}

/**
 * @param {{ takeAttempt?: () => string }} [launch] The app's launch client: inside an app it holds the key of the
 *   sign-in it started, which the completion sends instead of the browser's attempt cookie.
 */
function createMobileCallbackCompleter({ takeAttempt = noHeldAttempt } = {}) {
  /**
   * @param {{
   *   url?: string,
   *   fallbackReturnTo?: string,
   *   placementContext?: Record<string, any> | null,
   *   defaultProvider?: string,
   *   request?: import("../types.js").AuthRequest,
   *   refreshSession?: () => Promise<any>
   * }} options
   */
  async function completeFromUrl({
    url = "",
    fallbackReturnTo = "/",
    placementContext = null,
    defaultProvider = "",
    request,
    refreshSession
  }) {
    return completeOAuthCallbackFromUrl({
      url,
      fallbackReturnTo,
      allowedReturnToOrigins: resolveAllowedOriginsFromPlacementContext(placementContext),
      defaultProvider,
      request,
      refreshSession,
      attempt: takeAttempt()
    });
  }

  return Object.freeze({
    completeFromUrl
  });
}

/**
 * @param {{
 *   mobile?: import("../types.js").AuthMobile | null,
 *   pinia: import("@jskit-ai/kernel/client/types").ClientPinia,
 *   realtime: import("../types.js").AuthRealtime,
 *   shell: import("../types.js").AuthShell,
 *   vueApp: import("@jskit-ai/kernel/client/types").ClientVueApp
 * }} options
 */
function createAuthClient({ mobile, pinia, realtime, shell, vueApp }) {
  const placementRuntime = shell.placement;
  const loginRouteTarget = resolveSurfaceNavigationTargetFromPlacementContext(placementRuntime.getContext(), {
    path: "/auth/login",
    surfaceId: "auth"
  });
  const guard = createAuthGuardRuntime({
    loginRoute: loginRouteTarget.href,
    placementRuntime,
    realtimeSocket: realtime.socket
  });
  const mobileCallback = createMobileCallbackCompleter({ takeAttempt: mobile?.oauthLaunch?.takeAttempt });
  // Inside an app, Apple and Google sign in from the phone's own sheet when the app installed the plugin; every other
  // sign-in goes through the browser launch, as on the web.
  const socialSignIn = mobile?.appShell?.native === true
    ? createSocialSignIn({ plugin: mobile.nativePlugin(SOCIAL_LOGIN), settings: getClientAppConfig().mobile?.auth?.socialLogin || {} })
    : NO_SOCIAL_SIGN_IN;
  const oauthLaunch = Object.freeze({
    ...(mobile?.oauthLaunch || createPopupOAuthLaunchClient()),
    signInNatively: (provider) => signInWithNativeSheet({ provider, socialSignIn, request: authHttpRequest }),
    // A fresh authorization code from the phone's own sheet ("" where there is none), as deleting an Apple account asks.
    reauthorizeNatively: (provider) => (socialSignIn.supports(provider) ? socialSignIn.authorizationCode(provider) : Promise.resolve(""))
  });
  let stopAuthRefresh = releaseNothing;
  let releaseBeforeReconnect = releaseNothing;
  // Set before the socket's first handshake, which may come before initialize().
  let releaseHandshakeAuth = mobile?.appShell?.native === true ? realtime.setHandshakeAuth(socketTicketAuth) : releaseNothing;

  async function initialize() {
    const authStore = useAuthStore(pinia);
    authStore.attachRuntime(guard);
    await authStore.initialize();
    stopAuthRefresh = authStore.subscribe(() => {
      void shell.bootstrap.refresh("auth.state");
    });
    // A socket refused for an expired session reconnects with the cookies this
    // session read stores.
    releaseBeforeReconnect = realtime.setBeforeReconnect(() => guard.refresh());
    vueApp.provide(AUTH_GUARD_RUNTIME_INJECTION_KEY, guard);
    vueApp.provide(AUTH_OAUTH_LAUNCH_CLIENT_INJECTION_KEY, oauthLaunch);
  }

  function dispose() {
    stopAuthRefresh();
    stopAuthRefresh = releaseNothing;
    releaseBeforeReconnect();
    releaseBeforeReconnect = releaseNothing;
    releaseHandshakeAuth();
    releaseHandshakeAuth = releaseNothing;
    guard.dispose();
  }

  return Object.freeze({
    dispose,
    guard,
    initialize,
    mobileCallback,
    oauthLaunch
  });
}

export { createAuthClient, createMobileCallbackCompleter, NO_AUTH_REALTIME };
