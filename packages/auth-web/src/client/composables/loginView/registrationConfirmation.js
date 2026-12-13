import { AUTH_PATHS } from "@jskit-ai/auth-core/shared/authPaths";
import { replacePage } from "../../browser.js";
import { useJskitText } from "../../i18n.js";
import { CONFIRMATION_STEP, LOGIN_MODE, REGISTER_MODE } from "./constants.js";
import { confirmationTokenFromInput } from "./confirmationLink.js";
import { normalizeEmailAddress } from "./identityHelpers.js";
import { forgetPendingRegistration, readPendingRegistration, rememberPendingRegistration } from "./pendingRegistrationStorage.js";

// The refusals a confirmation answers with that the screen says in its own words, by code.
const CODE_WRONG = "auth.local.register.confirmationCodeWrong";
const CODE_EXPIRED = "auth.local.register.confirmationCodeExpired";
const ALREADY_CONFIRMED = "auth.local.register.alreadyConfirmed";
const LINK_USED = "auth.local.register.confirmationUsed";
const LINK_EXPIRED = "auth.local.register.confirmationExpired";
const PASSWORD_WRONG = "auth.local.register.confirmationPasswordInvalid";

// The emailed code: six digits, typed with or without spaces and dashes.
const CODE_PATTERN = /^\d{6}$/u;

function typedCode(input) {
  return String(input || "").replace(/[\s-]/gu, "");
}

function sameAddress(left, right) {
  const address = normalizeEmailAddress(left);
  return Boolean(address) && address === normalizeEmailAddress(right);
}

/**
 * The sign-in page's confirm-your-email steps, for a person signing up: the waiting screen with the emailed code, the
 * waiting tab that moves on when the email is confirmed elsewhere, and the page a confirmation link opens. The
 * password just chosen stays in this tab's memory only, and confirms a link opened in another of this browser's tabs.
 * @param {{
 *   state: import("../../types.js").LoginViewState,
 *   request: (path: string, options?: { method?: string, body?: object }) => Promise<any>,
 *   refreshSession: () => Promise<any>,
 *   completeLogin: () => Promise<void>,
 *   registerAgain: () => Promise<void>,
 *   signOut: () => Promise<unknown>,
 *   postToOtherTabs: (message: object) => void,
 *   setErrorMessage: (message: string) => void
 * }} options
 */
function createRegistrationConfirmation({
  state,
  request,
  refreshSession,
  completeLogin,
  registerAgain,
  signOut,
  postToOtherTabs,
  setErrorMessage
}) {
  const { serverMessage, t } = useJskitText();
  // The waiting registration is gone (its status read "expired"): a new code needs a new registration.
  let registrationGone = false;
  // The request this page sent its browser's other tabs to confirm its link; "" when none is open.
  let askedTabs = "";
  // A status read in flight, so the poll and a focus do not overlap.
  let readingStatus = false;

  function step(next) {
    state.confirmationStep.value = next;
  }

  function goIntoApp() {
    replacePage(state.requestedReturnTo.value);
  }

  /**
   * The waiting screen for `email`, after registering or after signing in to a registration still waiting. A code
   * needs this browser's handle; without one the screen says to open the email.
   * @param {{ email: string, password: string, pendingRegistration?: string, devCode?: string }} waiting
   */
  function waitForEmail({ email, password, pendingRegistration = "", devCode = "" }) {
    registrationGone = false;
    if (pendingRegistration) rememberPendingRegistration({ email, pendingRegistration });
    const usesCode = Boolean(pendingRegistration) && state.canEnterConfirmationCode.value;
    state.enterEmailConfirmationPendingState({
      step: usesCode ? CONFIRMATION_STEP.CODE : CONFIRMATION_STEP.INBOX,
      emailAddress: email,
      password,
      pendingRegistration,
      devCode
    });
  }

  /**
   * A sign-in refused because the registration still waits for its email: the waiting screen, with the code where
   * this tab made that registration.
   * @param {string} email
   * @param {string} password
   */
  function waitAfterUnconfirmedSignIn(email, password) {
    const stored = readPendingRegistration();
    waitForEmail({ email, password, pendingRegistration: sameAddress(stored?.email, email) ? stored.pendingRegistration : "" });
  }

  /** A reloaded tab keeps waiting on the registration it made; false when it made none. */
  function resumeWaiting() {
    const stored = readPendingRegistration();
    if (!stored) return false;
    waitForEmail({ email: stored.email, password: "", pendingRegistration: stored.pendingRegistration });
    return true;
  }

  // Signed in as the new account: into the app.
  async function confirmed(answer) {
    forgetPendingRegistration();
    state.applyRememberedAccountPreference({
      email: answer?.email || state.pendingEmailConfirmationAddress.value,
      displayName: answer?.username || answer?.email || state.pendingEmailConfirmationAddress.value,
      shouldRemember: state.rememberAccountOnDevice.value !== false
    });
    await completeLogin();
  }

  function refused(error) {
    switch (error?.code) {
      case CODE_WRONG:
        state.confirmationFieldError.value = serverMessage(error, t("jskit.auth.login.error.confirmRegistrationFailed"));
        return;
      case PASSWORD_WRONG:
        state.confirmationFieldError.value = t("jskit.auth.login.confirmEmail.passwordWrong");
        return;
      case CODE_EXPIRED:
        step(CONFIRMATION_STEP.EXPIRED);
        return;
      case ALREADY_CONFIRMED:
        return emailConfirmedElsewhere();
      case LINK_USED:
        step(CONFIRMATION_STEP.LINK_USED);
        return;
      case LINK_EXPIRED:
        step(CONFIRMATION_STEP.LINK_EXPIRED);
        return;
      default:
        setErrorMessage(serverMessage(error, t("jskit.auth.login.error.confirmRegistrationFailed")));
    }
  }

  async function sendConfirmation(body) {
    state.registrationConfirmPending.value = true;
    state.confirmationFieldError.value = "";
    state.clearTransientMessages();
    try {
      await confirmed(await request(AUTH_PATHS.REGISTER_CONFIRM, { method: "POST", body }));
    } catch (error) {
      await refused(error);
    } finally {
      state.registrationConfirmPending.value = false;
    }
  }

  function confirmLink(token) {
    return sendConfirmation({ token, password: String(state.password.value || "") });
  }

  /**
   * Confirm: the code typed on the waiting screen, a whole link pasted there (with the password this tab holds, or
   * asking for it), or, on a page a link opened, that link with the password typed.
   */
  async function confirmRegistration() {
    if (state.registrationConfirmPending.value) return;
    if (state.confirmationStep.value === CONFIRMATION_STEP.PASSWORD) {
      if (!state.password.value) {
        state.confirmationFieldError.value = t("jskit.auth.login.confirmEmail.passwordNeeded");
        return;
      }
      await confirmLink(state.confirmationLinkToken.value);
      return;
    }
    const linkToken = confirmationTokenFromInput(state.confirmationCode.value);
    if (linkToken) {
      state.confirmationLinkToken.value = linkToken;
      state.confirmationCode.value = "";
      if (state.password.value) await confirmLink(linkToken);
      else step(CONFIRMATION_STEP.PASSWORD);
      return;
    }
    const code = typedCode(state.confirmationCode.value);
    if (!CODE_PATTERN.test(code)) {
      state.confirmationFieldError.value = t("jskit.auth.login.confirmEmail.codeIncomplete");
      return;
    }
    await sendConfirmation({
      email: state.pendingEmailConfirmationAddress.value,
      pendingRegistration: state.pendingRegistration.value,
      code
    });
  }

  /**
   * The code field changed: its sixth digit, or a whole link pasted, confirms at once.
   * @param {string} input
   */
  async function confirmTypedCode(input) {
    state.confirmationFieldError.value = "";
    if (CODE_PATTERN.test(typedCode(input)) || confirmationTokenFromInput(input)) {
      await confirmRegistration();
    }
  }

  /**
   * The email got its account elsewhere (its link, in another tab or browser): the session that confirmed it, or a
   * sign-in with the password this tab holds, goes into the app; otherwise the screen says so and offers to sign in.
   */
  async function emailConfirmedElsewhere() {
    forgetPendingRegistration();
    const email = state.pendingEmailConfirmationAddress.value;
    const password = String(state.password.value || "");
    try {
      const session = await refreshSession();
      if (session?.authenticated && sameAddress(session.email, email)) {
        goIntoApp();
        return;
      }
      if (password) {
        const answer = await request(AUTH_PATHS.LOGIN, { method: "POST", body: { email, password } });
        await confirmed({ email, username: answer?.username });
        return;
      }
    } catch {
      // Not signed in after all: the screen offers to sign in.
    }
    step(CONFIRMATION_STEP.CONFIRMED);
  }

  /** The waiting tab reads its registration's status: confirmed elsewhere moves on, and expired says so. */
  async function checkRegistrationStatus() {
    if (!state.watchesRegistration.value || state.registrationConfirmPending.value || readingStatus) return;
    readingStatus = true;
    let answer;
    try {
      answer = await request(AUTH_PATHS.REGISTER_CONFIRMATION_STATUS, {
        method: "POST",
        body: { email: state.pendingEmailConfirmationAddress.value, pendingRegistration: state.pendingRegistration.value }
      });
    } catch {
      // Offline or busy: the next check tries again.
      return;
    } finally {
      readingStatus = false;
    }
    if (!state.watchesRegistration.value) return;
    if (answer?.status === "confirmed") {
      await emailConfirmedElsewhere();
    } else if (answer?.status === "expired") {
      registrationGone = true;
      step(CONFIRMATION_STEP.EXPIRED);
    }
  }

  /**
   * Send a new code (or a new email, or a new link): the waiting registration gets a new code and link. One that is
   * gone is registered again with the password this tab holds, or the sign-up starts again with its email.
   */
  async function resendRegisterConfirmationEmail() {
    const email = normalizeEmailAddress(state.pendingEmailConfirmationAddress.value);
    if (!email || (registrationGone && !state.password.value)) {
      state.switchMode(REGISTER_MODE);
      state.email.value = email;
      return;
    }
    state.registerConfirmationResendPending.value = true;
    state.clearTransientMessages();
    try {
      if (registrationGone) {
        state.email.value = email;
        await registerAgain();
        return;
      }
      const answer = await request(AUTH_PATHS.REGISTER_CONFIRMATION_RESEND, { method: "POST", body: { email } });
      if (answer?.confirmationCode) state.confirmationDevCode.value = answer.confirmationCode;
      state.confirmationCode.value = "";
      state.confirmationFieldError.value = "";
      state.confirmationResent.value = true;
      if (state.confirmationStep.value === CONFIRMATION_STEP.LINK_EXPIRED) step(CONFIRMATION_STEP.LINK_RESENT);
      else if (state.confirmationStep.value === CONFIRMATION_STEP.EXPIRED) {
        step(state.pendingRegistration.value && state.canEnterConfirmationCode.value ? CONFIRMATION_STEP.CODE : CONFIRMATION_STEP.INBOX);
      }
    } catch (error) {
      setErrorMessage(serverMessage(error, t("jskit.auth.login.error.resendConfirmationFailed")));
    } finally {
      state.registerConfirmationResendPending.value = false;
    }
  }

  /** Use a different email: the waiting registration is forgotten here, and the sign-up starts afresh. */
  function startWithDifferentEmail() {
    forgetPendingRegistration();
    registrationGone = false;
    state.switchMode(REGISTER_MODE);
    state.email.value = "";
  }

  /** Continue, or Sign in: into the app when a session is there, otherwise to sign in with the email filled in. */
  async function continueAfterConfirmation() {
    const email = state.pendingEmailConfirmationAddress.value;
    try {
      const session = await refreshSession();
      if (session?.authenticated) {
        goIntoApp();
        return;
      }
    } catch {
      // Signed out: sign in.
    }
    state.switchMode(LOGIN_MODE);
    state.email.value = email;
  }

  // The link's password, asked for here, unless a tab of this browser still waiting with it confirms the link there.
  function askForPassword() {
    state.password.value = "";
    state.confirmationFieldError.value = "";
    step(CONFIRMATION_STEP.PASSWORD);
    askedTabs = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
    postToOtherTabs({
      type: "confirm-request",
      id: askedTabs,
      token: state.confirmationLinkToken.value,
      email: state.pendingEmailConfirmationAddress.value
    });
  }

  /**
   * The page a confirmation link opened: what the link confirms decides what it asks, and a session already there is
   * asked about, never replaced unasked.
   * @param {string} token
   * @param {{ authenticated?: boolean, email?: string } | null} session
   */
  async function openConfirmationLink(token, session) {
    state.enterEmailConfirmationPendingState({ step: CONFIRMATION_STEP.CHECKING, linkToken: token });
    let answer;
    try {
      answer = await request(AUTH_PATHS.REGISTER_CONFIRMATION_INSPECT, { method: "POST", body: { token } });
    } catch {
      // Unread: confirming says what is wrong, if anything.
      answer = { status: "pending" };
    }
    state.pendingEmailConfirmationAddress.value = normalizeEmailAddress(answer?.email);
    if (answer?.status === "used") {
      step(CONFIRMATION_STEP.LINK_USED);
      return;
    }
    if (answer?.status !== "pending") {
      step(CONFIRMATION_STEP.LINK_EXPIRED);
      return;
    }
    if (session?.authenticated) {
      if (sameAddress(session.email, answer.email)) {
        step(CONFIRMATION_STEP.SAME_ACCOUNT);
        return;
      }
      state.signedInEmail.value = String(session.email || session.username || "");
      step(CONFIRMATION_STEP.OTHER_ACCOUNT);
      return;
    }
    askForPassword();
  }

  /** Confirm the link's email: the account signed in now is signed out first. */
  async function confirmOtherAccount() {
    state.registrationConfirmPending.value = true;
    try {
      await signOut();
      state.signedInEmail.value = "";
      askForPassword();
    } catch (error) {
      setErrorMessage(serverMessage(error, t("jskit.auth.login.error.confirmRegistrationFailed")));
    } finally {
      state.registrationConfirmPending.value = false;
    }
  }

  /** Stay as the account signed in now: the registration keeps waiting, and the app opens. */
  function stayAsCurrentAccount() {
    goIntoApp();
  }

  // Another tab opened a confirmation link for the email this tab waits on: this tab holds the password, so it
  // confirms the link and says how it went.
  async function confirmForOtherTab({ id, token, email }) {
    const holds = state.isEmailConfirmationPending.value &&
      Boolean(state.password.value) &&
      !state.confirmationLinkToken.value &&
      sameAddress(email, state.pendingEmailConfirmationAddress.value);
    if (!holds || !token) return;
    postToOtherTabs({ type: "confirm-accepted", id });
    let answer;
    try {
      answer = await request(AUTH_PATHS.REGISTER_CONFIRM, { method: "POST", body: { token, password: state.password.value } });
    } catch {
      postToOtherTabs({ type: "confirm-failed", id });
      return;
    }
    postToOtherTabs({ type: "confirm-done", id });
    await confirmed(answer);
  }

  /**
   * A message from another of this browser's tabs on this page.
   * @param {{ type?: string, id?: string, token?: string, email?: string } | null} message
   */
  async function handleConfirmationMessage(message) {
    if (message?.type === "confirm-request") {
      await confirmForOtherTab({ id: String(message.id || ""), token: String(message.token || ""), email: String(message.email || "") });
      return;
    }
    if (!askedTabs || message?.id !== askedTabs) return;
    if (message.type === "confirm-accepted") {
      step(CONFIRMATION_STEP.CHECKING);
    } else if (message.type === "confirm-done") {
      askedTabs = "";
      try {
        await completeLogin();
      } catch (error) {
        setErrorMessage(serverMessage(error, t("jskit.auth.login.error.confirmRegistrationFailed")));
        step(CONFIRMATION_STEP.PASSWORD);
      }
    } else if (message.type === "confirm-failed") {
      askedTabs = "";
      step(CONFIRMATION_STEP.PASSWORD);
    }
  }

  return Object.freeze({
    waitForEmail,
    waitAfterUnconfirmedSignIn,
    resumeWaiting,
    openConfirmationLink,
    confirmRegistration,
    confirmTypedCode,
    checkRegistrationStatus,
    resendRegisterConfirmationEmail,
    startWithDifferentEmail,
    continueAfterConfirmation,
    confirmOtherAccount,
    stayAsCurrentAccount,
    handleConfirmationMessage
  });
}

export { createRegistrationConfirmation };
