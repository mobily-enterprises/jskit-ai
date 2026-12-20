import { AppError } from "@jskit-ai/kernel/server/runtime/errors";
import { admittedByInvitation, registrationClosedError, resolveRegistrationProfileOptions, validateEmailInput } from "./accounts.js";
import { buildAuthPayload } from "./authPayloads.js";
import {
  confirmationCodeHash,
  newConfirmationCode,
  newConfirmationLinkToken,
  newPendingRegistration,
  readConfirmationLinkToken,
  readPendingRegistration,
  sameSecret,
  typedConfirmationCode
} from "./registrationReferences.js";
import { waitParams } from "./signInThrottle.js";
import { createId, isExpiredIso, isoFromNow, sha256Base64url } from "./tokens.js";

const CONFIRMATION_TOKEN_TTL_SECONDS = 24 * 60 * 60;
// Wrong codes a registration's code takes before it is dead and a new one must be sent.
const CONFIRMATION_CODE_MAX_FAILURES = 5;
// Codes one network address may try, right ones included, in a window, whatever registration they are for.
const CONFIRMATION_CODE_ATTEMPTS = Object.freeze({ limit: 10, windowMs: 15 * 60 * 1000 });
const CONFIRM_BY_LINK = "link";
const CONFIRM_WITHOUT_LINK = "without-link";

/**
 * The confirmation mode while no `auth.local.confirmation-mode` is installed:
 * every registration waits for its link.
 * @type {import("../types.js").AuthLocalConfirmationMode}
 */
async function confirmEveryRegistrationByLink() {
  return CONFIRM_BY_LINK;
}

/**
 * The confirmation sender while no `auth.local.confirmation-sender` is
 * installed: it logs each link, which development also shows on the sign-in screen.
 * @param {import("@jskit-ai/kernel/server/types").RuntimeLogger} logger
 * @returns {import("../types.js").AuthLocalConfirmationSender}
 */
function createLoggedConfirmationSender(logger) {
  return async function logConfirmationLink({ email, confirmationUrl, code }) {
    logger.info({ email, confirmationUrl, ...(code && { code }) }, "Local auth email confirmation URL created.");
  };
}

function emailTakenError() {
  return new AppError(409, "An account already exists for this email.", { code: "auth.local.register.emailTaken" });
}

// A link that no registration waits for: expired, replaced by a newer one, or unknown, which reads as expired.
function confirmationExpiredError() {
  return new AppError(400, "This link has expired. Send a new one.", { code: "auth.local.register.confirmationExpired" });
}

// A link whose email got its account after the link was sent: it was used, or the email confirmed another way.
function confirmationUsedError() {
  return new AppError(400, "This link has already been used. Sign in.", { code: "auth.local.register.confirmationUsed" });
}

function confirmationCodeWrongError() {
  return new AppError(400, "That code isn't right. Check the email and try again.", {
    code: "auth.local.register.confirmationCodeWrong"
  });
}

// A code with no registration of this browser's to confirm: expired, replaced, or dead after its wrong guesses.
function confirmationCodeExpiredError() {
  return new AppError(400, "That code has expired. Send a new one.", { code: "auth.local.register.confirmationCodeExpired" });
}

// A code typed after this browser's registration was confirmed, by its link or its code elsewhere.
function alreadyConfirmedError() {
  return new AppError(400, "This email address is already confirmed. Sign in.", { code: "auth.local.register.alreadyConfirmed" });
}

function confirmationCodeRateLimitedError(waitMs) {
  const params = waitParams(waitMs);
  const unit = params.count === 1 ? "minute" : "minutes";
  return new AppError(429, `Too many codes were tried from this network. Try again in ${params.count} ${unit}.`, {
    code: "auth.local.register.confirmationCodeRateLimited",
    params,
    headers: { "retry-after": String(params.retryAfterSeconds) }
  });
}

function confirmationPasswordInvalidError() {
  const code = "auth.local.register.confirmationPasswordInvalid";
  const message = "That is not the password this registration was made with. Enter the password you registered with, or register again.";
  return new AppError(400, message, {
    code,
    details: {
      fieldErrors: { password: message },
      fieldErrorCodes: { password: { code, params: {} } }
    }
  });
}

/**
 * Registration with email confirmation: registering keeps the account waiting,
 * with no account, profile or session, until the email is confirmed, which creates the account and signs the person
 * in. The email carries a link and an 8-character code (letters and digits), both stored only as hashes, and both expire with the registration
 * after a day; asking for a new link replaces both, and registering the email again replaces the waiting registration
 * whole, so a waiting registration never keeps the email from its owner.
 *
 * Each confirmation proves the email and that the registration is the confirming person's own, so whoever registered
 * an email, in whatever order, the account it creates has a password the person confirming chose. The link proves
 * the email, with the registration's password; the code proves the email, with the pending-registration handle that
 * only the browser that made the registration was given. A code takes five wrong guesses, then is dead until a new
 * one is sent, and each network address tries ten codes a quarter of an hour. The application's confirmation mode
 * may instead confirm a registration without a link (confirmsWithoutLink).
 * @param {object} dependencies
 * @param {import("../types.js").AuthLocalBackend} dependencies.backend
 * @param {import("../types.js").AuthLocalConfig} dependencies.config
 * @param {import("../types.js").AuthLocalConfirmationMode} dependencies.confirmationMode The
 *   `auth.local.confirmation-mode`, or confirmEveryRegistrationByLink.
 * @param {import("@jskit-ai/auth-core/server/types").AuthInvitationContextResolver} dependencies.invitationContextResolver
 * @param {import("../types.js").AuthLocalFirstAccountSetup} dependencies.firstAccountSetup
 * @param {import("../types.js").AuthLocalConfirmationSender} dependencies.confirmationSender The
 *   `auth.local.confirmation-sender`, or one made by createLoggedConfirmationSender;
 *   in development without a sender, links and codes also go in the response.
 * @param {import("../types.js").AuthLocalDeliveries} dependencies.deliveries Sends each new
 *   link a resend asks for after its request has answered.
 * @param {import("@jskit-ai/kernel/server/types").RuntimeLogger} dependencies.logger
 * @param {import("../types.js").AuthLocalPasswords} dependencies.passwords
 * @param {import("@jskit-ai/auth-core/server/types").AuthProfileProjector} dependencies.profileProjector
 * @param {import("@jskit-ai/kernel/server/types").RuntimeHttpRateLimits} dependencies.rateLimits Where each network
 *   address's code attempts are counted.
 * @param {import("../types.js").AuthLocalSessions} dependencies.sessions
 */
function createLocalEmailConfirmation({
  backend,
  config,
  confirmationMode,
  confirmationSender,
  deliveries,
  firstAccountSetup,
  invitationContextResolver,
  logger,
  passwords,
  profileProjector,
  rateLimits,
  sessions
}) {
  const { confirmationDelivery, sessionSecret } = config;

  // A new link and code for the email, with the hashes and expiry its registration keeps, and no wrong guesses yet.
  function newConfirmation(email) {
    const token = newConfirmationLinkToken(email, sessionSecret);
    const code = newConfirmationCode();
    return {
      token,
      code,
      stored: {
        tokenHash: sha256Base64url(token),
        codeHash: confirmationCodeHash(email, code),
        codeFailures: 0,
        expiresAt: isoFromNow(CONFIRMATION_TOKEN_TTL_SECONDS)
      }
    };
  }

  // Development without a sender also shows the link and the code, so they can be used without an email.
  async function deliver(email, { token, code }) {
    const confirmationUrl = `${config.appPublicUrl}/auth/login?confirmation_token=${encodeURIComponent(token)}`;
    await confirmationSender({ email, confirmationUrl, code });
    return confirmationDelivery === "dev-response" ? { confirmationUrl, confirmationCode: code } : {};
  }

  /**
   * True when the email has an account created since `issuedAtMs`: a registration of it was confirmed after a
   * reference to it was issued.
   * @param {string} email
   * @param {number} issuedAtMs
   */
  async function confirmedSince(email, issuedAtMs) {
    const user = await backend.withRecords((records) => records.users.findByEmail(email));
    return Boolean(user && Date.parse(user.createdAt) >= issuedAtMs);
  }

  /**
   * The registration still waiting for this email that the pending-registration handle was given for, or null.
   * @param {import("../types.js").AuthLocalRegistration | null} registration
   * @param {string} handle
   */
  function ownWaitingRegistration(registration, handle) {
    const waiting = registration && !isExpiredIso(registration.expiresAt) ? registration : null;
    return waiting && sameSecret(waiting.handleHash, sha256Base64url(handle)) ? waiting : null;
  }

  /**
   * True when the application's confirmation mode answers exactly "without-link" for this registration: it chose to
   * create the account without proof of the address. Any other answer is a link; one that is neither answer is
   * logged, since the application meant something else.
   * @param {string} email
   */
  async function confirmsWithoutLink(email) {
    const mode = await confirmationMode({ email });
    if (mode !== CONFIRM_BY_LINK && mode !== CONFIRM_WITHOUT_LINK) {
      logger.warn(
        { mode: typeof mode === "string" ? mode : typeof mode },
        'auth.local.confirmation-mode answered neither "link" nor "without-link", so the registration waits for its link.'
      );
    }
    return mode === CONFIRM_WITHOUT_LINK;
  }

  /**
   * Keeps a registration, already validated and with its password hashed,
   * until its email is confirmed. It replaces a registration already waiting
   * for that email, with its link, code and handle. The answer carries the new handle, `pendingRegistration`, for
   * the browser that registered.
   * @param {{ email: string, displayName: string, password: object, invitation: object | null }} registration
   */
  async function begin({ email, displayName, password, invitation }) {
    const confirmation = newConfirmation(email);
    const pendingRegistration = newPendingRegistration(email, sessionSecret);
    await backend.withTransaction(async (tx) => {
      if (await tx.users.findByEmail(email)) {
        throw emailTakenError();
      }
      const now = new Date().toISOString();
      await tx.registrations.deleteExpired(now);
      await tx.registrations.save({
        email,
        displayName,
        password,
        invitation,
        handleHash: sha256Base64url(pendingRegistration),
        ...confirmation.stored,
        createdAt: now
      });
    });
    return {
      actor: null,
      session: null,
      requiresEmailConfirmation: true,
      email,
      pendingRegistration,
      ...(await deliver(email, confirmation))
    };
  }

  /**
   * Creates the account of the registration `findCurrent` reads in the creating transaction, and signs the person
   * in. It works once: of two confirmations at once, on one server or two, the one whose delete removed the
   * registration creates the account. With self-registration off, a registration no invitation admitted creates the
   * app's first account or nothing, decided as it is created.
   * @param {import("../types.js").AuthLocalRegistration} waiting The registration as the confirmation checked it.
   * @param {(tx: import("../types.js").AuthLocalBackendTransaction) => Promise<import("../types.js").AuthLocalRegistration | null>} findCurrent
   *   The registration, still as checked, or null.
   * @param {() => Promise<never>} refuseGone Refuses a confirmation whose registration is gone.
   * @param {object | null} request
   */
  async function createAccount(waiting, findCurrent, refuseGone, request) {
    const profileOptions = await resolveRegistrationProfileOptions(invitationContextResolver, waiting.invitation, waiting.email);
    const first = !config.selfRegistration && !admittedByInvitation(invitationContextResolver, profileOptions);
    const outcome = await backend.withTransaction(async (tx) => {
      const registration = await findCurrent(tx);
      if (!registration || isExpiredIso(registration.expiresAt)) {
        return { gone: true };
      }
      // Only the delete that removed it confirms: a confirmation that read it before another's delete removed it
      // finds nothing to delete.
      if ((await tx.registrations.delete(registration.email)) < 1) {
        return { gone: true };
      }
      if (await tx.users.findByEmail(registration.email)) {
        return { taken: true };
      }
      // The link or code was sent to the email, so using it confirms the email.
      const input = {
        id: createId("usr"),
        email: registration.email,
        displayName: registration.displayName,
        password: registration.password,
        emailVerifiedAt: new Date().toISOString()
      };
      const user = first ? await tx.users.createFirst(input) : await tx.users.create(input);
      if (!user) {
        return { closed: true };
      }
      return { user, session: await sessions.createSessionForUser(tx, user, { request }) };
    });
    // Refused after the transaction, so a used-up registration stays deleted.
    if (outcome.gone) {
      return refuseGone();
    }
    if (outcome.taken) {
      throw emailTakenError();
    }
    if (outcome.closed) {
      throw registrationClosedError();
    }
    firstAccountSetup.accountCreated();
    sessions.recordSignInEvent("signedIn", { method: "confirmation", userId: outcome.user.id, email: outcome.user.email }, request);
    return buildAuthPayload({ user: outcome.user, session: outcome.session, profileProjector, profileOptions });
  }

  /**
   * Refuses a link no registration waits for: used, when its email got an account after the link was issued;
   * expired otherwise, which an unknown link reads as.
   * @param {string} token
   */
  async function refuseLink(token) {
    const link = readConfirmationLinkToken(token, sessionSecret);
    if (link && (await confirmedSince(link.email, link.issuedAtMs))) {
      throw confirmationUsedError();
    }
    throw confirmationExpiredError();
  }

  /**
   * Confirms from the link's code and the password the registration was made with. A wrong password creates
   * nothing and keeps the registration and its link.
   * @param {{ token: string, password?: string }} input
   * @param {object | null} request
   */
  async function confirmByLink(input, request) {
    const token = String(input.token || "").trim();
    const tokenHash = sha256Base64url(token);
    const waiting = await backend.withTransaction((tx) => tx.registrations.findByTokenHash(tokenHash));
    if (!waiting || isExpiredIso(waiting.expiresAt)) {
      return refuseLink(token);
    }
    if (!(await passwords.verifyPassword(String(input.password || ""), waiting.password))) {
      throw confirmationPasswordInvalidError();
    }
    // Every save gives a registration a new link code, so the one this code still finds has the password just checked.
    return createAccount(waiting, (tx) => tx.registrations.findByTokenHash(tokenHash), () => refuseLink(token), request);
  }

  /**
   * Refuses a code whose registration is not this browser's waiting one: already confirmed, when the email got an
   * account after the handle was issued; expired otherwise.
   * @param {string} email
   * @param {string} handle
   */
  async function refuseCode(email, handle) {
    const issuedAtMs = readPendingRegistration(handle, email, sessionSecret);
    if (issuedAtMs && (await confirmedSince(email, issuedAtMs))) {
      throw alreadyConfirmedError();
    }
    throw confirmationCodeExpiredError();
  }

  /**
   * Confirms from the code sent to the email and the pending-registration handle of the browser that registered.
   * Each address's attempts count first, right codes included, so one over its limit is refused unchecked. A wrong
   * code counts against the registration, whose code is dead at its fifth; the registration and its link stay.
   * @param {{ email?: string, pendingRegistration?: string, code?: string }} input
   * @param {object | null} request
   */
  async function confirmByCode(input, request) {
    const address = String(request?.ip || "");
    if (address) {
      const attempt = await rateLimits.hit(`auth.local.confirmation-code ${address}`, CONFIRMATION_CODE_ATTEMPTS.windowMs);
      if (attempt.hits > CONFIRMATION_CODE_ATTEMPTS.limit) {
        throw confirmationCodeRateLimitedError(attempt.ttlMs);
      }
    }
    const email = validateEmailInput(input.email);
    const handle = String(input.pendingRegistration || "");
    const code = typedConfirmationCode(input.code);
    const checked = await backend.withTransaction(async (tx) => {
      const waiting = ownWaitingRegistration(await tx.registrations.lock(email), handle);
      if (!waiting) {
        return { gone: true };
      }
      if (!waiting.codeHash || waiting.codeFailures >= CONFIRMATION_CODE_MAX_FAILURES) {
        return { dead: true };
      }
      if (code && sameSecret(waiting.codeHash, confirmationCodeHash(email, code))) {
        return { waiting };
      }
      const codeFailures = waiting.codeFailures + 1;
      await tx.registrations.save({ ...waiting, codeFailures });
      return codeFailures >= CONFIRMATION_CODE_MAX_FAILURES ? { dead: true } : { wrong: true };
    });
    if (checked.gone) {
      return refuseCode(email, handle);
    }
    if (checked.dead) {
      throw confirmationCodeExpiredError();
    }
    if (checked.wrong) {
      throw confirmationCodeWrongError();
    }
    const { waiting } = checked;
    // The code is still the one checked (a resend replaces it), and not dead since.
    const stillChecked = async (tx) => {
      const current = ownWaitingRegistration(await tx.registrations.lock(email), handle);
      const unchanged = current && current.codeHash === waiting.codeHash && current.codeFailures < CONFIRMATION_CODE_MAX_FAILURES;
      return unchanged ? current : null;
    };
    return createAccount(waiting, stillChecked, () => refuseCode(email, handle), request);
  }

  /**
   * Creates the account a registration was waiting to create, and signs the person in, from either its link's code
   * (`token`) with the password it registered with, or the code sent to its email (`code`) with its email and the
   * pending-registration handle its browser was given.
   * @param {{ token?: string, password?: string, email?: string, pendingRegistration?: string, code?: string }} input
   * @param {object | null} [request] The request that confirms it, where the new session is first seen from and
   *   whose address a code's attempts count against.
   */
  function confirm(input, request = null) {
    return input.token ? confirmByLink(input, request) : confirmByCode(input, request);
  }

  /**
   * Whether the registration a browser started is still waiting, was confirmed (its email got an account after the
   * handle was issued, by its link or its code, here or anywhere), or neither, which is expired. Only the handle's
   * own browser learns anything: any other handle, or the handle with another email, reads as expired, as for an
   * email nobody registered.
   * @param {{ email: string, pendingRegistration: string }} input
   * @returns {Promise<{ ok: true, status: "pending" | "confirmed" | "expired" }>}
   */
  async function status(input) {
    const email = validateEmailInput(input.email);
    const handle = String(input.pendingRegistration || "");
    const registration = await backend.withRecords((records) => records.registrations.findByEmail(email));
    if (ownWaitingRegistration(registration, handle)) {
      return { ok: true, status: "pending" };
    }
    const issuedAtMs = readPendingRegistration(handle, email, sessionSecret);
    return { ok: true, status: issuedAtMs && (await confirmedSince(email, issuedAtMs)) ? "confirmed" : "expired" };
  }

  /**
   * What a confirmation link is for, so a page can say which email it confirms before confirming: "pending" while
   * its registration waits for it, "used" once its email got an account after it was issued, "expired" otherwise.
   * `email` is the one it was sent to, which its holder already has; an unknown link answers no email.
   * @param {{ token: string }} input
   * @returns {Promise<{ ok: true, status: "pending" | "used" | "expired", email?: string }>}
   */
  async function inspect(input) {
    const token = String(input.token || "").trim();
    const waiting = await backend.withRecords((records) => records.registrations.findByTokenHash(sha256Base64url(token)));
    if (waiting && !isExpiredIso(waiting.expiresAt)) {
      return { ok: true, status: "pending", email: waiting.email };
    }
    const link = readConfirmationLinkToken(token, sessionSecret);
    if (!link) {
      return { ok: true, status: "expired" };
    }
    return { ok: true, status: (await confirmedSince(link.email, link.issuedAtMs)) ? "used" : "expired", email: link.email };
  }

  /**
   * A new link and code for the registration waiting for this email, replacing its old ones, with its wrong guesses
   * forgotten; null when none waits. The registration, its handle included, stays.
   * @param {string} email
   */
  async function renewConfirmation(email) {
    const confirmation = newConfirmation(email);
    const renewed = await backend.withTransaction(async (tx) => {
      const registration = await tx.registrations.findByEmail(email);
      if (!registration || isExpiredIso(registration.expiresAt)) {
        return false;
      }
      await tx.registrations.save({ ...registration, ...confirmation.stored });
      return true;
    });
    return renewed ? confirmation : null;
  }

  /**
   * Sends a waiting registration a new link and code, which replace the old
   * ones; the registration, its password and handle included, stays as it is. An expired
   * registration no longer waits: it registers again. The answer is the same,
   * at once, whether or not a registration waits for that email: the
   * registration is looked up, and its link renewed and emailed, after the
   * answer (deliveries), and a sender's failure is logged instead.
   * Development's `dev-response` delivery puts the link and code in the answer instead,
   * so it renews them first.
   * @param {{ email: string }} input
   */
  async function resend(input) {
    const email = validateEmailInput(input.email);
    const resent = {
      ok: true,
      message: "If a registration is waiting for that email, a new confirmation link has been sent.",
      messageCode: "auth.local.register.confirmationResent",
      messageParams: {}
    };
    if (confirmationDelivery === "dev-response") {
      const confirmation = await renewConfirmation(email);
      return { ...resent, ...(confirmation ? await deliver(email, confirmation) : {}) };
    }
    deliveries.send("the email confirmation email", email, async () => {
      const confirmation = await renewConfirmation(email);
      if (confirmation) {
        await deliver(email, confirmation);
      }
    });
    return resent;
  }

  /**
   * True when a registration still waits for this email and the password is
   * the one it chose, so the sign-in is refused as unconfirmed; a wrong
   * password stays an ordinary failed sign-in.
   * @param {import("../types.js").AuthLocalBackendTransaction} tx
   * @param {string} email
   * @param {(registration: import("../types.js").AuthLocalRegistration) => Promise<boolean>} passwordMatches
   */
  async function isWaitingWithPassword(tx, email, passwordMatches) {
    const registration = await tx.registrations.findByEmail(email);
    return Boolean(registration && !isExpiredIso(registration.expiresAt) && (await passwordMatches(registration)));
  }

  return Object.freeze({
    confirmsWithoutLink,
    begin,
    confirm,
    status,
    inspect,
    resend,
    isWaitingWithPassword
  });
}

export {
  CONFIRMATION_TOKEN_TTL_SECONDS,
  confirmEveryRegistrationByLink,
  createLocalEmailConfirmation,
  createLoggedConfirmationSender
};
