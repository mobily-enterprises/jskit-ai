const AUTH_PATHS = Object.freeze({
  REGISTER: "/api/register",
  REGISTER_CONFIRMATION_RESEND: "/api/register/confirmation/resend",
  REGISTER_CONFIRM: "/api/register/confirm",
  // A pending registration's status for the browser that made it, and what a confirmation link confirms.
  REGISTER_CONFIRMATION_STATUS: "/api/register/confirmation/status",
  REGISTER_CONFIRMATION_INSPECT: "/api/register/confirmation/inspect",
  LOGIN: "/api/login",
  LOGIN_OTP_REQUEST: "/api/login/otp/request",
  LOGIN_OTP_VERIFY: "/api/login/otp/verify",
  LOGIN_PASS: "/api/login/pass",
  OAUTH_START_TEMPLATE: "/api/oauth/:provider/start",
  OAUTH_COMPLETE: "/api/oauth/complete",
  PASSWORD_FORGOT: "/api/password/forgot",
  PASSWORD_RECOVERY: "/api/password/recovery",
  PASSWORD_RESET: "/api/password/reset",
  DEV_LOGIN_AS: "/api/dev-auth/login-as",
  LOGOUT: "/api/logout",
  SESSION: "/api/session",
  // An app's session, kept by the app: new tokens for its refresh token, and sign-out.
  APP_SESSION_REFRESH: "/api/session/app/refresh",
  APP_SESSION_REVOKE: "/api/session/app/revoke",
  // What a connection that cannot send headers asks for first: a ticket for one stream, or a signed link to one path.
  SESSION_TICKET: "/api/session/ticket",
  SESSION_LINK: "/api/session/link",
  // Many signed links in one request: a screen showing many pictures signs them together.
  SESSION_LINKS: "/api/session/links",
  // A signed link to this path starts a frame's own session, then goes on to the path in `to`.
  SESSION_FRAME: "/api/session/frame",
  // Sign-in from the phone's own Apple or Google sheet: a nonce first, then the sheet's identity token.
  APP_NATIVE_SIGN_IN_NONCE: "/api/session/app/native-nonce",
  APP_NATIVE_SIGN_IN: "/api/session/app/native-sign-in",
  // Sign in with Apple answers by form_post here, and Apple's server-to-server notifications arrive here.
  APPLE_CALLBACK: "/api/oauth/apple/callback",
  APPLE_NOTIFICATIONS: "/api/oauth/apple/notifications",
  SECOND_FACTOR: "/api/second-factor",
  SECOND_FACTOR_SETUP: "/api/second-factor/setup",
  SECOND_FACTOR_SETUP_CONFIRM: "/api/second-factor/setup/confirm",
  SECOND_FACTOR_VERIFY: "/api/second-factor/verify",
  SECOND_FACTOR_RECOVERY_CODES: "/api/second-factor/recovery-codes",
  EMAIL_CHANGE: "/api/email-change",
  EMAIL_CHANGE_CONFIRM: "/api/email-change/confirm"
});

function buildAuthOauthStartPath(provider) {
  const providerId = encodeURIComponent(
    String(provider || "")
      .trim()
      .toLowerCase()
  );
  return AUTH_PATHS.OAUTH_START_TEMPLATE.replace(":provider", providerId);
}

export { AUTH_PATHS, buildAuthOauthStartPath };
