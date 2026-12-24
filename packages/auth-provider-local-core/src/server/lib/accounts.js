import { AppError } from "@jskit-ai/kernel/server/runtime/errors";
import { AUTH_PASSWORD_MAX_LENGTH } from "@jskit-ai/auth-core/shared/authConstraints";
import { ensureDevAuthExchangeAvailable, isDevAuthBootstrapEnabled } from "@jskit-ai/auth-core/server/devAuth";
import { normalizeEmail } from "@jskit-ai/auth-core/server/utils";
import { AUTH_TEXTS, authFieldErrorDetails, createAuthError } from "@jskit-ai/auth-core/server/authTexts";
import { invitationAsGiven } from "@jskit-ai/auth-core/server/authExtensions";
import { DEV_AUTH_SESSION_PURPOSE, buildAuthPayload, buildAuthResult, buildProfileChangePayload, findExistingAppProfile } from "./authPayloads.js";
import {
  forgottenFailuresBefore,
  recordSignInFailure,
  signInAttemptsError,
  signInLockedError,
  signInWaitMs
} from "./signInThrottle.js";
import { createId, randomToken } from "./tokens.js";

/** An account created through a provider has no password until recovery sets one. */
const NO_PASSWORD = Object.freeze({ algorithm: "", version: "", salt: "", hash: "" });

function normalizeDisplayName(value, email) {
  const displayName = String(value || "").trim();
  if (displayName) {
    return displayName;
  }
  return email.split("@")[0] || "User";
}

/**
 * Accounts created through a provider store NO_PASSWORD; any other stored
 * record, in whatever format the password strategy uses, is a password.
 */
function hasPassword(user) {
  const record = user?.password;
  return record && typeof record === "object" ? Boolean(record.hash) : Boolean(record);
}

/** A refusal of the typed password, named on the `password` field. */
function passwordFieldError({ code, params, message }) {
  return new AppError(400, message, {
    code,
    params,
    details: {
      fieldErrors: {
        password: message
      },
      fieldErrorCodes: {
        password: { code, params }
      }
    }
  });
}

/**
 * Refuses a password shorter than `minLength` (the configured
 * AUTH_LOCAL_PASSWORD_MIN_LENGTH) as too short, or longer than local auth
 * stores (AUTH_PASSWORD_MAX_LENGTH) as too long.
 * @param {unknown} password
 * @param {number} minLength
 */
function validatePasswordInput(password, minLength) {
  const normalizedPassword = String(password || "");
  if (normalizedPassword.length < minLength) {
    throw passwordFieldError({
      code: "auth.local.password.tooShort",
      params: { min: minLength },
      message: `Password must be at least ${minLength} characters.`
    });
  }
  if (normalizedPassword.length > AUTH_PASSWORD_MAX_LENGTH) {
    throw passwordFieldError({
      code: "auth.local.password.tooLong",
      params: { max: AUTH_PASSWORD_MAX_LENGTH },
      message: `Password must be at most ${AUTH_PASSWORD_MAX_LENGTH} characters.`
    });
  }
}

/**
 * The refusal of a disabled account's sign-in that proved who it is (its password, its provider or a pass): what the
 * application wrote when it disabled the account, or a plain sentence when it wrote nothing. Without that proof a
 * sign-in of a disabled account fails as any other does, so the refusal tells no one else the account exists.
 * @param {{ disabledMessage?: string }} user
 */
function accountDisabledError(user) {
  return new AppError(403, user.disabledMessage || "This account is disabled.", { code: "auth.local.login.disabled" });
}

function validateEmailInput(email) {
  const normalized = normalizeEmail(email);
  if (!normalized || !normalized.includes("@")) {
    throw new AppError(400, "Enter a valid email address.", {
      code: "auth.local.email.invalid",
      details: {
        fieldErrors: {
          email: "Enter a valid email address."
        },
        fieldErrorCodes: {
          email: { code: "auth.local.email.invalid", params: {} }
        }
      }
    });
  }
  return normalized;
}

/** fields: { field: AUTH_TEXTS entry }; the error says the first field's text. */
function devLoginAsValidationError(fields = {}) {
  const [first = AUTH_TEXTS.devUserRequired] = Object.values(fields);
  return createAuthError(first, {
    details: authFieldErrorDetails(fields)
  });
}

function devLoginAsUserNotFound({ email = "", userId = "" } = {}) {
  return devLoginAsValidationError({
    ...(userId ? { userId: AUTH_TEXTS.devUserNotFound } : {}),
    ...(email ? { email: AUTH_TEXTS.devUserNotFound } : {})
  });
}

function normalizeInvitationInput(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  const token = String(value.token || value.inviteToken || "").trim();
  if (!token) {
    return null;
  }
  return {
    token,
    source: String(value.source || "workspace-invite").trim() || "workspace-invite"
  };
}

/**
 * The profile options an invitation gives a new account: none without one.
 * @param {import("@jskit-ai/auth-core/server/types").AuthInvitationContextResolver} invitationContextResolver
 * @param {unknown} invitationInput
 * @param {string} email
 */
async function resolveRegistrationProfileOptions(invitationContextResolver, invitationInput, email) {
  const invitation = normalizeInvitationInput(invitationInput);
  if (!invitation) {
    return {};
  }
  const resolvedInvitation = await invitationContextResolver.resolveInvitationContext({ ...invitation, email });
  return {
    source: resolvedInvitation?.source || "workspace-invite",
    invitation: resolvedInvitation
  };
}

/**
 * True when an invitation a feature resolved admits the registration while self-registration is off; one passed
 * through as given proves nothing.
 * @param {import("@jskit-ai/auth-core/server/types").AuthInvitationContextResolver} invitationContextResolver
 * @param {{ invitation?: object }} profileOptions resolveRegistrationProfileOptions' answer.
 */
function admittedByInvitation(invitationContextResolver, profileOptions) {
  return invitationContextResolver !== invitationAsGiven && Boolean(profileOptions.invitation);
}

function registrationClosedError() {
  return new AppError(403, "This app's accounts are by invitation only.", { code: "auth.local.register.closed" });
}

/**
 * The accounts of local auth: registering one (which waits for its email to
 * be confirmed while config.emailConfirmation is on, unless an invitation sent
 * to that email or the first account's setup code admits it, or the
 * application's confirmation mode confirms it without a link), signing in with its
 * password (failures slow the account down, as config.signInThrottle says, and
 * each email address has config.signInAttempts attempts a window) or
 * as a dev user, and renaming it. Whether a registration is the app's first
 * account is decided in the transaction that creates it (the backend's
 * users.createFirst), so of two at once, on one server or several, exactly one is.
 * @param {object} dependencies
 * @param {boolean} dependencies.appProfileProjection True when the application keeps profiles.
 * @param {import("../types.js").AuthLocalBackend} dependencies.backend
 * @param {import("../types.js").AuthLocalConfig} dependencies.config
 * @param {ReturnType<typeof import("./emailConfirmation.js").createLocalEmailConfirmation>} dependencies.emailConfirmation
 * @param {import("../types.js").AuthLocalFirstAccountSetup} dependencies.firstAccountSetup
 * @param {import("@jskit-ai/auth-core/server/types").AuthInvitationContextResolver} dependencies.invitationContextResolver
 * @param {import("../types.js").AuthLocalPasswords} dependencies.passwords
 * @param {import("@jskit-ai/auth-core/server/types").AuthProfileProjector} dependencies.profileProjector
 * @param {import("@jskit-ai/kernel/server/types").RuntimeHttpRateLimits} dependencies.rateLimits Where each email
 *   address's sign-in attempts are counted.
 * @param {import("../types.js").AuthLocalSessions} dependencies.sessions
 */
function createLocalAccounts({
  appProfileProjection,
  backend,
  config,
  emailConfirmation,
  firstAccountSetup,
  invitationContextResolver,
  passwords,
  profileProjector,
  rateLimits,
  sessions
}) {
  if (!rateLimits) {
    throw new TypeError("createLocalAccounts() takes rateLimits, the runtime.http.rate-limits each email address's sign-in attempts count in.");
  }
  const { devAuth } = config;

  // A feature's resolver gives an invitation only while it can be used, so one it resolved that was sent to this
  // email and has not expired proves the email: its link reached that address. One passed through as given, or one
  // whose resolver does not say whom it was sent to, proves nothing.
  function invitationProvesEmail(invitation, email) {
    if (invitationContextResolver === invitationAsGiven || !invitation?.email) return false;
    if (normalizeEmail(invitation.email) !== email) return false;
    return invitation.expiresAt == null || new Date(invitation.expiresAt).getTime() > Date.now();
  }

  /**
   * Creates the account and its session in one transaction: as the app's first (`first`) only while it has no
   * account, answering null, with nothing created, once it has one; its address confirmed now when `emailProven`.
   */
  function createAccount({ email, displayName, password }, { first, emailProven }, request) {
    const input = {
      id: createId("usr"),
      email,
      displayName,
      password,
      ...(emailProven && { emailVerifiedAt: new Date().toISOString() })
    };
    return backend.withTransaction(async (tx) => {
      if (await tx.users.findByEmail(email)) {
        throw new AppError(409, "An account already exists for this email.", { code: "auth.local.register.emailTaken" });
      }
      const user = first ? await tx.users.createFirst(input) : await tx.users.create(input);
      return user && { user, session: await sessions.createSessionForUser(tx, user, { request }) };
    });
  }

  async function signedInAsRegistered(result, profileOptions, request) {
    firstAccountSetup.accountCreated();
    sessions.recordSignInEvent("signedIn", { method: "registration", userId: result.user.id, email: result.user.email }, request);
    return {
      ...(await buildAuthPayload({
        user: result.user,
        session: result.session,
        profileProjector,
        profileOptions
      })),
      requiresEmailConfirmation: false
    };
  }

  /**
   * With self-registration off, an account registers only by an invitation a feature resolved, or as the app's first
   * account: the transaction that creates it decides that (createAccount's `first`), and a registration that waits
   * for its link is decided by its confirmation. An app that has an account already refuses it at once.
   */
  async function register(input, request = null) {
    const email = validateEmailInput(input.email);
    validatePasswordInput(input.password, config.passwordMinLength);
    const displayName = normalizeDisplayName(input.displayName, email);
    const setupAdmitted = await firstAccountSetup.admitRegistration(input.setupCode);
    // Checked now, so a registration with an invitation it cannot use is refused at once.
    const profileOptions = await resolveRegistrationProfileOptions(invitationContextResolver, input.invitation, email);
    const closed = !config.selfRegistration && !admittedByInvitation(invitationContextResolver, profileOptions);
    if (closed && !setupAdmitted && (await backend.withTransaction((tx) => tx.users.hasAny()))) {
      throw registrationClosedError();
    }
    const account = { email, displayName, password: await passwords.hashPassword(input.password) };
    if (setupAdmitted) {
      // The first account, admitted by the setup code only the operator can read, needs no link: its address is
      // proven at creation, so it is created confirmed (emailVerifiedAt).
      const first = await createAccount(account, { first: true, emailProven: true }, request);
      if (first) return signedInAsRegistered(first, profileOptions, request);
      // Another registration, on this server or another, became the first account since the setup code was checked:
      // this one registers as any other.
      if (closed) throw registrationClosedError();
    }
    // An invited person needs no link, nor does a registration the application's confirmation mode chose to confirm
    // without one: each is an address proven at creation. With confirmation off, any other registration is created
    // unconfirmed.
    const emailProven = invitationProvesEmail(profileOptions.invitation, email) ||
      (config.emailConfirmation && (await emailConfirmation.confirmsWithoutLink(email)));
    if (config.emailConfirmation && !emailProven) {
      return emailConfirmation.begin({ ...account, invitation: normalizeInvitationInput(input.invitation) });
    }
    const created = await createAccount(account, { first: closed, emailProven }, request);
    if (!created) throw registrationClosedError();
    return signedInAsRegistered(created, profileOptions, request);
  }

  // The record a sign-in checks its password against when its email has no password to check, made once from a
  // random password nobody knows. A rejected one is not kept, so the next sign-in makes it again.
  let unmatchable = null;
  function unmatchableRecord() {
    unmatchable ??= passwords.hashPassword(randomToken(32)).catch((error) => {
      unmatchable = null;
      throw error;
    });
    return unmatchable;
  }

  /**
   * Signs in with a password. Each account's failures are counted, whether or
   * not the account exists, so the wait they cause says nothing about which
   * accounts exist; while an account waits its password is not checked. Nor
   * does a failure's time: a sign-in whose email has no password to check (no
   * account, or one created through a provider) checks the password against one
   * nobody knows, as long as checking a wrong one takes. A successful sign-in,
   * or a password reset, forgets the failures. A disabled account's right
   * password is refused with the account's message; its wrong one is an
   * ordinary failure. Before any of that, each attempt counts against its email
   * address's config.signInAttempts, right passwords included, in one atomic hit
   * of the rate-limit counts every server shares; one over them is refused
   * unchecked until the window ends. The sign-in, or its refusal with the reason,
   * is a sign-in event.
   */
  async function login(input, request = null) {
    const email = validateEmailInput(input.email);
    const password = String(input.password || "");
    // Counted before the password is checked, and outside the transaction, so attempts sent at once, to any server,
    // all count and none holds a second database connection.
    const attempt = await rateLimits.hit(`auth.local.sign-in ${email}`, config.signInAttempts.windowMs);
    if (attempt.hits > config.signInAttempts.limit) {
      const userId = (await backend.withRecords((records) => records.users.findByEmail(email)))?.id || "";
      sessions.recordSignInEvent("failed", { method: "password", reason: "rateLimited", userId, email }, request);
      throw signInAttemptsError(attempt.ttlMs);
    }
    const outcome = await backend.withTransaction(async (tx) => {
      const now = Date.now();
      const failures = await tx.signInFailures.find(email);
      const waitMs = signInWaitMs(failures, now);
      if (waitMs > 0) {
        // Only for the sign-in event: the password is not checked.
        return { waitMs, userId: (await tx.users.findByEmail(email))?.id || "" };
      }
      let checked = false;
      const passwordMatches = (record) => {
        checked = true;
        return passwords.verifyPassword(password, record);
      };
      const user = await tx.users.findByEmail(email);
      // Whatever config.emailConfirmation says now: a registration made while it was on still waits.
      if (!user && (await emailConfirmation.isWaitingWithPassword(tx, email, (registration) =>
        passwordMatches(registration.password)))) {
        return { unconfirmed: true };
      }
      if (!user || !hasPassword(user) || !(await passwordMatches(user.password))) {
        if (!checked) {
          await passwords.verifyPassword(password, await unmatchableRecord());
        }
        await tx.signInFailures.deleteBefore(forgottenFailuresBefore(now));
        await tx.signInFailures.save(recordSignInFailure(config.signInThrottle, failures, email, now));
        return { failed: true, userId: user?.id || "" };
      }
      if (user.disabled) {
        return { disabled: user };
      }
      if (failures) {
        await tx.signInFailures.clear(email);
      }
      return { user, session: await sessions.createSessionForUser(tx, user, { request }) };
    });
    // Refused after the transaction, so the failure it records is kept.
    const refused = (reason, userId = "") =>
      sessions.recordSignInEvent("failed", { method: "password", reason, userId, email }, request);
    if (outcome.waitMs) {
      refused("locked", outcome.userId);
      throw signInLockedError(outcome.waitMs);
    }
    if (outcome.failed) {
      refused("invalidCredentials", outcome.userId);
      throw createAuthError(AUTH_TEXTS.invalidCredentials);
    }
    if (outcome.unconfirmed) {
      refused("unconfirmed");
      throw createAuthError(AUTH_TEXTS.emailUnconfirmed);
    }
    if (outcome.disabled) {
      refused("disabled", outcome.disabled.id);
      throw accountDisabledError(outcome.disabled);
    }
    sessions.recordSignInEvent("signedIn", { method: "password", userId: outcome.user.id, email: outcome.user.email }, request);
    // After the transaction, as register does: the profile projector works in transactions of its own, so a sign-in
    // that synchronized the profile inside this one held two database connections at once.
    return buildAuthPayload({ user: outcome.user, session: outcome.session, profileProjector });
  }

  function devAuthBootstrapEnabled() {
    return isDevAuthBootstrapEnabled(devAuth);
  }

  async function devLoginAs(input, request) {
    ensureDevAuthExchangeAvailable(devAuth, request);
    const userId = String(input.userId || "").trim();
    const email = normalizeEmail(input.email || "");
    if (!userId && !email) {
      throw devLoginAsValidationError({
        userId: AUTH_TEXTS.devUserRequired,
        email: AUTH_TEXTS.devUserRequired
      });
    }

    // The user is found, its app profile read and its session created one after the other, never the profile inside a
    // transaction: the profile projector reads on a connection of its own, so a sign-in that read it inside one held
    // two database connections at once, and as many sign-ins at once as the pool has connections waited for ever.
    const user = await backend.withTransaction(async (tx) => {
      const userById = userId ? await tx.users.findById(userId) : null;
      return userById || (email ? tx.users.findByEmail(email) : null);
    });
    if (!user || user.disabled) {
      throw devLoginAsUserNotFound({ email, userId });
    }
    const appProfile = await findExistingAppProfile(user, profileProjector);
    if (appProfileProjection && !appProfile) {
      throw devLoginAsUserNotFound({ email, userId });
    }
    const session = await backend.withTransaction((tx) => sessions.createSessionForUser(tx, user, {
      purpose: DEV_AUTH_SESSION_PURPOSE,
      request
    }));
    return buildAuthResult({ user, session, appProfile });
  }

  async function updateDisplayName(request, input) {
    const authResult = await sessions.authenticateRequest(request);
    if (authResult.authenticated !== true) {
      throw createAuthError(AUTH_TEXTS.sessionRequired);
    }
    const displayName = String(input.displayName || "").trim();
    if (!displayName) {
      throw createAuthError(AUTH_TEXTS.displayNameRequired);
    }
    const user = await backend.withTransaction((tx) => tx.users.updateProfile(authResult.actor.providerUserId, { displayName }));
    if (!user) {
      throw createAuthError(AUTH_TEXTS.sessionRequired);
    }
    // After the transaction, so the request holds one database connection at a time (see login).
    const changed = await buildProfileChangePayload({ user, profileProjector });
    sessions.updateRequestActor(request, changed.actor);
    return changed;
  }

  return Object.freeze({
    register,
    login,
    isDevAuthBootstrapEnabled: devAuthBootstrapEnabled,
    devLoginAs,
    updateDisplayName
  });
}

export {
  NO_PASSWORD,
  accountDisabledError,
  admittedByInvitation,
  createLocalAccounts,
  hasPassword,
  normalizeDisplayName,
  registrationClosedError,
  resolveRegistrationProfileOptions,
  validateEmailInput,
  validatePasswordInput
};
