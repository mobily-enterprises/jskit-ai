const LOGIN_MODE = "login";
const REGISTER_MODE = "register";
const FORGOT_MODE = "forgot";
const OTP_MODE = "otp";
const EMAIL_CONFIRMATION_MODE = "confirm-email";

// What the confirm-your-email mode shows. While waiting for the email: the code field ("code"), only the email to open
// where this browser cannot take a code ("inbox"), or a dead code ("expired"); then "confirmed" when the email got its
// account elsewhere. On a page a confirmation link opened: "checking" while it is read, "password" to confirm it,
// "other-account" or "same-account" when a session is already there, "link-used", "link-expired", and "link-resent"
// once a new one is sent.
const CONFIRMATION_STEP = Object.freeze({
  CODE: "code",
  INBOX: "inbox",
  EXPIRED: "expired",
  CONFIRMED: "confirmed",
  CHECKING: "checking",
  PASSWORD: "password",
  OTHER_ACCOUNT: "other-account",
  SAME_ACCOUNT: "same-account",
  LINK_USED: "link-used",
  LINK_EXPIRED: "link-expired",
  LINK_RESENT: "link-resent"
});

// Message keys per mode; an empty entry shows nothing. Every mode has a title, the page's one h1.
const AUTH_TITLE_BY_MODE = Object.freeze({
  [LOGIN_MODE]: "jskit.auth.login.title.login",
  [REGISTER_MODE]: "jskit.auth.login.title.register",
  [FORGOT_MODE]: "jskit.auth.login.title.forgot",
  [OTP_MODE]: "jskit.auth.login.title.otp",
  [EMAIL_CONFIRMATION_MODE]: "jskit.auth.login.title.confirmEmail"
});

const AUTH_SUBTITLE_BY_MODE = Object.freeze({
  [LOGIN_MODE]: "",
  [REGISTER_MODE]: "",
  [FORGOT_MODE]: "jskit.auth.login.subtitle.forgot",
  [OTP_MODE]: "jskit.auth.login.subtitle.otp"
});

const SUBMIT_LABEL_BY_MODE = Object.freeze({
  [LOGIN_MODE]: "jskit.auth.login.submit.login",
  [REGISTER_MODE]: "jskit.auth.login.submit.register",
  [FORGOT_MODE]: "jskit.auth.login.submit.forgot",
  [OTP_MODE]: "jskit.auth.login.submit.otp",
  [EMAIL_CONFIRMATION_MODE]: "jskit.auth.login.submit.confirmEmail"
});

export {
  LOGIN_MODE,
  REGISTER_MODE,
  FORGOT_MODE,
  OTP_MODE,
  EMAIL_CONFIRMATION_MODE,
  CONFIRMATION_STEP,
  AUTH_TITLE_BY_MODE,
  AUTH_SUBTITLE_BY_MODE,
  SUBMIT_LABEL_BY_MODE
};
