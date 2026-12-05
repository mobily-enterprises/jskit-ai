import { AUTH_PATHS } from "@jskit-ai/auth-core/shared/authPaths";

// A Capacitor app's session, as http-runtime's app credentials: the access token in memory only, the refresh token in
// the secure store (and in memory once read, so biometric unlock asks once per launch). An access token is refused,
// so the refresh token buys new tokens (it rotates); a refused refresh forgets the session. Sign-out revokes the
// session on the server first, then forgets it.

/** For the store's own refresh and sign-out calls: an app's request, carrying no access token, never refreshing. */
const TOKENLESS_APP_CREDENTIALS = Object.freeze({
  active: true,
  async authorization() {
    return "";
  },
  async refresh() {
    return false;
  },
  async save() {},
  async signOut() {}
});

/**
 * @param {{ secureStore: ReturnType<typeof import("../native/secureStore.js").createSecureStore>, client: { request: Function }, serverAddress?: string }} options
 *   `client` sends the store's own calls, made with TOKENLESS_APP_CREDENTIALS. `serverAddress` is the app's server
 *   (config.mobile.apiBaseUrl): its origin is the one address besides a server path the token goes to.
 */
function createAppTokenStore({ secureStore, client, serverAddress = "" }) {
  const serverOrigin = serverAddress ? new URL(serverAddress).origin : "";
  let accessToken = "";
  let refreshToken = "";
  let refreshing = null;

  async function authorization() {
    return accessToken ? `Bearer ${accessToken}` : "";
  }

  /** @param {{ accessToken: string, refreshToken: string }} appSession */
  async function save(appSession) {
    accessToken = appSession.accessToken;
    refreshToken = appSession.refreshToken;
    await secureStore.write(refreshToken);
  }

  async function forget() {
    accessToken = "";
    refreshToken = "";
    await secureStore.clear();
  }

  async function storedRefreshToken() {
    if (!refreshToken) {
      refreshToken = (await secureStore.read()).token;
    }
    return refreshToken;
  }

  async function refreshOnce() {
    const presented = await storedRefreshToken();
    if (!presented) {
      return false;
    }
    try {
      await save(await client.request(AUTH_PATHS.APP_SESSION_REFRESH, { method: "POST", body: { refreshToken: presented } }));
      return true;
    } catch (error) {
      if (error?.status === 401) {
        await forget();
      }
      return false;
    }
  }

  /** New tokens for the refresh token; one refresh at a time, which every refused request waits for. */
  function refresh() {
    refreshing ??= refreshOnce().finally(() => {
      refreshing = null;
    });
    return refreshing;
  }

  async function signOut() {
    const presented = await storedRefreshToken();
    if (presented) {
      await client.request(AUTH_PATHS.APP_SESSION_REVOKE, { method: "POST", body: { refreshToken: presented } });
    }
    await forget();
  }

  return Object.freeze({
    active: true,
    serverOrigin,
    authorization,
    refresh,
    save,
    signOut
  });
}

export { TOKENLESS_APP_CREDENTIALS, createAppTokenStore };
