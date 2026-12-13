import { AUTH_PATHS, buildAuthOauthStartPath } from "./authPaths.js";

/**
 * Sends one request and answers the response body, as the HTTP client's
 * request does.
 * @typedef {(path: string, options?: { method?: string, body?: unknown }) => Promise<any>} AuthApiRequest
 */

/**
 * The auth API's calls, each one request to its auth path.
 * @param {{ request: AuthApiRequest }} dependencies
 */
function createApi({ request }) {
  function session() {
    return request(AUTH_PATHS.SESSION);
  }

  function register(payload) {
    return request(AUTH_PATHS.REGISTER, { method: "POST", body: payload });
  }

  function resendRegisterConfirmation(payload) {
    return request(AUTH_PATHS.REGISTER_CONFIRMATION_RESEND, { method: "POST", body: payload });
  }

  function confirmRegistration(payload) {
    return request(AUTH_PATHS.REGISTER_CONFIRM, { method: "POST", body: payload });
  }

  function registrationStatus(payload) {
    return request(AUTH_PATHS.REGISTER_CONFIRMATION_STATUS, { method: "POST", body: payload });
  }

  function inspectRegistrationConfirmation(payload) {
    return request(AUTH_PATHS.REGISTER_CONFIRMATION_INSPECT, { method: "POST", body: payload });
  }

  function login(payload) {
    return request(AUTH_PATHS.LOGIN, { method: "POST", body: payload });
  }

  function requestOtp(payload) {
    return request(AUTH_PATHS.LOGIN_OTP_REQUEST, { method: "POST", body: payload });
  }

  function verifyOtp(payload) {
    return request(AUTH_PATHS.LOGIN_OTP_VERIFY, { method: "POST", body: payload });
  }

  // The provider's start address, with the page to return to and the invitation the sign-in starts from, when given.
  function oauthStartUrl(provider, options = {}) {
    const oauthStartPath = buildAuthOauthStartPath(provider);
    const params = new URLSearchParams();
    for (const name of ["returnTo", "invitationToken"]) {
      const value = String(options[name] || "").trim();
      if (value) {
        params.set(name, value);
      }
    }
    const query = params.toString();
    return query ? `${oauthStartPath}?${query}` : oauthStartPath;
  }

  function oauthComplete(payload) {
    return request(AUTH_PATHS.OAUTH_COMPLETE, { method: "POST", body: payload });
  }

  function devLoginAs(payload) {
    return request(AUTH_PATHS.DEV_LOGIN_AS, { method: "POST", body: payload });
  }

  function requestPasswordReset(payload) {
    return request(AUTH_PATHS.PASSWORD_FORGOT, { method: "POST", body: payload });
  }

  function completePasswordRecovery(payload) {
    return request(AUTH_PATHS.PASSWORD_RECOVERY, { method: "POST", body: payload });
  }

  function resetPassword(payload) {
    return request(AUTH_PATHS.PASSWORD_RESET, { method: "POST", body: payload });
  }

  function logout() {
    return request(AUTH_PATHS.LOGOUT, { method: "POST" });
  }

  return Object.freeze({
    session,
    register,
    resendRegisterConfirmation,
    confirmRegistration,
    registrationStatus,
    inspectRegistrationConfirmation,
    login,
    requestOtp,
    verifyOtp,
    oauthStartUrl,
    oauthComplete,
    devLoginAs,
    requestPasswordReset,
    completePasswordRecovery,
    resetPassword,
    logout
  });
}

export { createApi };
