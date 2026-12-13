const AUTH_ACTION_IDS = Object.freeze({
  REGISTER: "auth.register",
  REGISTER_CONFIRMATION_RESEND: "auth.register.confirmation.resend",
  REGISTER_CONFIRM: "auth.register.confirm",
  REGISTER_CONFIRMATION_STATUS: "auth.register.confirmation.status",
  REGISTER_CONFIRMATION_INSPECT: "auth.register.confirmation.inspect",
  LOGIN_PASSWORD: "auth.login.password",
  LOGIN_OTP_REQUEST: "auth.login.otp.request",
  LOGIN_OTP_VERIFY: "auth.login.otp.verify",
  LOGIN_OAUTH_START: "auth.login.oauth.start",
  LOGIN_OAUTH_COMPLETE: "auth.login.oauth.complete",
  DEV_LOGIN_AS: "auth.dev.loginAs",
  LOGOUT: "auth.logout",
  SESSION_READ: "auth.session.read",
  PASSWORD_RESET_REQUEST: "auth.password.reset.request",
  PASSWORD_RECOVERY_COMPLETE: "auth.password.recovery.complete",
  PASSWORD_RESET: "auth.password.reset"
});

export { AUTH_ACTION_IDS };
