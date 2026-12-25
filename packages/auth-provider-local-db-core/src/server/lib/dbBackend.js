import { normalizeEmail } from "@jskit-ai/auth-core/server/utils";
import { isDuplicateEntryError } from "@jskit-ai/database-runtime/shared/duplicateEntry";
import { ConflictError } from "@jskit-ai/kernel/server/runtime/errors";
import { passedOn } from "@jskit-ai/resource-runtime/server";
import { IDENTITIES_TABLE } from "./identityStore.js";
import { NO_LOGIN_ENDINGS } from "./loginEndings.js";
import { secondFactorRecords } from "./secondFactorRecords.js";
import { usedPassRecords } from "./usedPassRecords.js";
import {
  deleteById,
  findById,
  findOne,
  optionalDateTime,
  patchExisting,
  readDateTime,
  replaceById,
  requiredDateTime,
  text
} from "./tableRecords.js";

const TABLES = Object.freeze({
  users: "auth_local_users",
  sessions: "auth_local_sessions",
  recovery: "auth_local_recovery",
  identities: IDENTITIES_TABLE,
  oauthAttempts: "auth_local_oauth_attempts",
  signInFailures: "auth_local_sign_in_failures",
  registrations: "auth_local_registrations",
  secondFactors: "auth_local_second_factors",
  passes: "auth_local_used_passes",
  connectionTickets: "auth_local_connection_tickets"
});

// The tables local sign-in keeps outside table resources, for an app test's expectEveryTableOwned infrastructureTables.
const INFRASTRUCTURE_TABLES = Object.freeze([IDENTITIES_TABLE, TABLES.connectionTickets]);

// A session's conditional update compares only whose session it is and where it stands.
const SESSION_CONDITIONS = Object.freeze(["userId", "purpose", "revokedAt"]);

function requireSessionConditions(onlyIf) {
  if (!onlyIf || typeof onlyIf !== "object" || Array.isArray(onlyIf) || Object.keys(onlyIf).length < 1 ||
    Object.keys(onlyIf).some((key) => !SESSION_CONDITIONS.includes(key))) {
    throw new TypeError(`auth.local.sessions.update() takes onlyIf with ${SESSION_CONDITIONS.join(", ")} only.`);
  }
}

// A user's recovery tokens are of a kind by the start of their ids: a password reset's are `rec_`, an app's own
// kinds (such as a sign-in link) have prefixes of their own.
function requireIdPrefix(idPrefix) {
  if (typeof idPrefix !== "string" || !idPrefix) {
    throw new TypeError("auth.local.recovery.consumeForUser() takes the idPrefix of the tokens it consumes, such as \"rec_\".");
  }
}

// What a disabled account's sign-in is told is at most this long, as its column keeps it.
const DISABLED_MESSAGE_MAX_LENGTH = 500;

// The account an owner call changes: a call without one is a mistake, never "no such account".
function requireUserId(userId, method) {
  if (!text(userId).trim()) {
    throw new TypeError(`auth.local.accounts.${method}() takes the id of the account it changes.`);
  }
}

// The message a disabled account's sign-in is told, or null for none (local sign-in then says the account is disabled).
function storedDisabledMessage(message) {
  if (message === undefined || message === null) {
    return null;
  }
  if (typeof message !== "string" || message.length > DISABLED_MESSAGE_MAX_LENGTH) {
    throw new TypeError(`auth.local.accounts.disable() takes a message of at most ${DISABLED_MESSAGE_MAX_LENGTH} characters.`);
  }
  return message.trim() ? message : null;
}

const PASSWORD_FIELDS = Object.freeze(["algorithm", "version", "salt", "hash"]);
// A password record that is not scrypt's four fields (a custom strategy's string, such as a bcrypt or argon2 hash, or
// an object of its own) is kept whole as JSON in password_hash, its algorithm and version marking it so.
const RECORD_ALGORITHM = "jskit-record";
const RECORD_VERSION = "json";
const PASSWORD_HASH_MAX_LENGTH = 512;

/** True for a record of the four password fields alone, each text: scrypt's, or NO_PASSWORD. */
function isFieldsRecord(password) {
  return Boolean(password) && typeof password === "object" && !Array.isArray(password) &&
    Object.keys(password).every((key) => PASSWORD_FIELDS.includes(key)) &&
    PASSWORD_FIELDS.every((key) => typeof (password[key] ?? "") === "string") &&
    password.algorithm !== RECORD_ALGORITHM;
}

function readPassword(record) {
  if (record.passwordAlgorithm === RECORD_ALGORITHM && record.passwordVersion === RECORD_VERSION) {
    return JSON.parse(text(record.passwordHash));
  }
  return {
    algorithm: text(record.passwordAlgorithm),
    version: text(record.passwordVersion),
    salt: text(record.passwordSalt),
    hash: text(record.passwordHash)
  };
}

function writePassword(password = {}) {
  if (isFieldsRecord(password)) {
    return {
      passwordAlgorithm: text(password.algorithm),
      passwordVersion: text(password.version),
      passwordSalt: text(password.salt),
      passwordHash: text(password.hash)
    };
  }
  const json = JSON.stringify(password ?? null);
  if (json.length > PASSWORD_HASH_MAX_LENGTH) {
    throw new TypeError(
      `Local auth's database backend keeps a password record of at most ${PASSWORD_HASH_MAX_LENGTH} characters as JSON; ` +
        `the password strategy's hashPassword() answered one of ${json.length}.`
    );
  }
  return { passwordAlgorithm: RECORD_ALGORITHM, passwordVersion: RECORD_VERSION, passwordSalt: "", passwordHash: json };
}

function mapUser(record) {
  if (!record) {
    return null;
  }
  return {
    id: text(record.id),
    email: text(record.email),
    displayName: text(record.displayName),
    password: readPassword(record),
    createdAt: readDateTime(record.createdAt),
    updatedAt: readDateTime(record.updatedAt),
    emailVerifiedAt: readDateTime(record.emailVerifiedAt),
    disabled: record.disabled === true || record.disabled === 1 || record.disabled === "1",
    disabledMessage: text(record.disabledMessage),
    pendingEmail: text(record.pendingEmail),
    passwordChangedAt: readDateTime(record.passwordChangedAt),
    emailChangedAt: readDateTime(record.emailChangedAt)
  };
}

function mapSession(record) {
  if (!record) {
    return null;
  }
  return {
    id: text(record.id),
    userId: text(record.userId),
    tokenHash: text(record.tokenHash),
    previousTokenHash: text(record.previousTokenHash),
    purpose: String(record.purpose || "normal"),
    createdAt: readDateTime(record.createdAt),
    expiresAt: readDateTime(record.expiresAt),
    revokedAt: readDateTime(record.revokedAt),
    secondFactorAt: readDateTime(record.secondFactorAt),
    ip: text(record.ip),
    userAgent: text(record.userAgent),
    lastSeenAt: readDateTime(record.lastSeenAt),
    signInIp: text(record.signInIp),
    signInUserAgent: text(record.signInUserAgent)
  };
}

function mapRecovery(record) {
  if (!record) {
    return null;
  }
  return {
    id: text(record.id),
    userId: text(record.userId),
    tokenHash: text(record.tokenHash),
    createdAt: readDateTime(record.createdAt),
    expiresAt: readDateTime(record.expiresAt),
    usedAt: readDateTime(record.usedAt)
  };
}

function mapOAuthAttempt(record) {
  if (!record) {
    return null;
  }
  return {
    browserKeyHash: text(record.id),
    provider: text(record.provider),
    intent: text(record.intent),
    userId: text(record.userId),
    state: text(record.state),
    nonce: text(record.nonce),
    codeVerifier: text(record.codeVerifier),
    returnTo: text(record.returnTo),
    invitationToken: text(record.invitationToken),
    setupCodeHash: text(record.setupCodeHash),
    createdAt: readDateTime(record.createdAt),
    expiresAt: readDateTime(record.expiresAt)
  };
}

function mapSignInFailures(record) {
  if (!record) {
    return null;
  }
  return {
    email: text(record.id),
    failures: Number(record.failures || 0),
    lastFailedAt: readDateTime(record.lastFailedAt),
    lockedUntil: readDateTime(record.lockedUntil)
  };
}

function mapRegistration(record) {
  if (!record) {
    return null;
  }
  const invitationToken = text(record.invitationToken);
  return {
    email: text(record.id),
    displayName: text(record.displayName),
    password: readPassword(record),
    invitation: invitationToken ? { token: invitationToken, source: text(record.invitationSource) } : null,
    tokenHash: text(record.tokenHash),
    handleHash: text(record.handleHash),
    codeHash: text(record.codeHash),
    codeFailures: Number(record.codeFailures || 0),
    createdAt: readDateTime(record.createdAt),
    expiresAt: readDateTime(record.expiresAt)
  };
}

function registrationRecord(input = {}) {
  return {
    displayName: text(input.displayName),
    ...writePassword(input.password),
    invitationToken: input.invitation?.token ? String(input.invitation.token) : null,
    invitationSource: input.invitation?.token ? text(input.invitation.source) : null,
    tokenHash: text(input.tokenHash),
    handleHash: text(input.handleHash),
    codeHash: text(input.codeHash),
    codeFailures: Number(input.codeFailures || 0),
    createdAt: requiredDateTime(input.createdAt),
    expiresAt: requiredDateTime(input.expiresAt)
  };
}

function userRecord(input = {}) {
  const createdAt = requiredDateTime(input.createdAt);
  return {
    id: text(input.id),
    email: text(input.email),
    displayName: text(input.displayName),
    ...writePassword(input.password),
    disabled: input.disabled === true,
    createdAt,
    updatedAt: requiredDateTime(input.updatedAt, createdAt),
    // An account made by a confirmation link has its email confirmed then.
    emailVerifiedAt: optionalDateTime(input.emailVerifiedAt)
  };
}

function sessionRecord(input = {}) {
  const createdAt = requiredDateTime(input.createdAt);
  return {
    id: text(input.id),
    userId: text(input.userId),
    tokenHash: text(input.tokenHash),
    purpose: String(input.purpose || "normal"),
    expiresAt: requiredDateTime(input.expiresAt),
    revokedAt: optionalDateTime(input.revokedAt),
    secondFactorAt: optionalDateTime(input.secondFactorAt),
    ip: input.ip ? String(input.ip) : null,
    userAgent: input.userAgent ? String(input.userAgent) : null,
    lastSeenAt: optionalDateTime(input.lastSeenAt),
    signInIp: input.signInIp ? String(input.signInIp) : null,
    signInUserAgent: input.signInUserAgent ? String(input.signInUserAgent) : null,
    createdAt,
    updatedAt: requiredDateTime(input.updatedAt, createdAt)
  };
}

function recoveryRecord(input = {}) {
  const createdAt = requiredDateTime(input.createdAt);
  return {
    id: text(input.id),
    userId: text(input.userId),
    tokenHash: text(input.tokenHash),
    expiresAt: requiredDateTime(input.expiresAt),
    usedAt: optionalDateTime(input.usedAt),
    createdAt,
    updatedAt: requiredDateTime(input.updatedAt, createdAt)
  };
}

function oauthAttemptRecord(input = {}) {
  return {
    id: text(input.browserKeyHash),
    provider: text(input.provider),
    intent: text(input.intent),
    userId: input.userId ? String(input.userId) : null,
    state: text(input.state),
    nonce: text(input.nonce),
    codeVerifier: text(input.codeVerifier),
    returnTo: text(input.returnTo),
    invitationToken: input.invitationToken ? String(input.invitationToken) : null,
    setupCodeHash: input.setupCodeHash ? String(input.setupCodeHash) : null,
    expiresAt: requiredDateTime(input.expiresAt),
    createdAt: requiredDateTime(input.createdAt)
  };
}

/**
 * Local auth's accounts.
 * @param {import("@jskit-ai/resource-runtime/server/types").ResourceHandle} users
 * @param {object} options
 * @param {import("./loginEndings.js").LoginEndings} endings
 */
function userRecords(users, options, endings) {
  async function hasAny() {
    return (await users.query({ page: { size: 1 } }, options)).records.length > 0;
  }

  return Object.freeze({
    // The app's first account, created only while there is no account; null, creating nothing, when there is one. The
    // unique first_account admits one: of two at once, on one server or two, the later insert fails with a duplicate
    // entry (left as the database's, so withTransaction runs the transaction again), and the run again finds the first.
    async createFirst(input) {
      if (await hasAny()) {
        return null;
      }
      const record = userRecord(input);
      await users.create({ ...record, firstAccount: true }, { ...options, returning: "none" });
      return mapUser(record);
    },
    async create(input) {
      const record = userRecord(input);
      try {
        await users.create(record, { ...options, returning: "none" });
      } catch (error) {
        if (isDuplicateEntryError(error)) {
          throw new ConflictError("An account with this id or email already exists.", { code: "auth.local.accounts.exists", cause: error });
        }
        throw error;
      }
      return mapUser(record);
    },
    async findById(userId) {
      return mapUser(await findById(users, userId, options));
    },
    async findByEmail(email) {
      return mapUser(await findOne(users, "email", email, options));
    },
    // The table's unique email keeps one account per email.
    async findAllByEmail(email) {
      const user = mapUser(await findOne(users, "email", email, options));
      return user ? [user] : [];
    },
    hasAny,
    // A reset and a change alike: the password changed now.
    async updatePassword(userId, passwordRecord) {
      const now = requiredDateTime();
      const changes = { ...writePassword(passwordRecord), passwordChangedAt: now, updatedAt: now };
      return mapUser(await patchExisting(users, userId, changes, options));
    },
    async updateProfile(userId, updates = {}) {
      const changes = { updatedAt: requiredDateTime() };
      if (typeof updates.displayName === "string") {
        changes.displayName = updates.displayName;
      }
      return mapUser(await patchExisting(users, userId, changes, options));
    },
    // Using an emailed link proves the account owns its email address; the first proof is kept.
    async markEmailVerified(userId) {
      const id = text(userId);
      if (!id) {
        return null;
      }
      await users.patch(id, { emailVerifiedAt: requiredDateTime() }, { ...options, onlyIf: { emailVerifiedAt: null }, missing: "skip", returning: "none" });
      return mapUser(await users.get(id, {}, { ...options, missing: "skip" }));
    },
    // Every sign-in and session of a disabled account is refused; a sign-in that proves who it is is told the message.
    async disable(userId, { message } = {}) {
      requireUserId(userId, "disable");
      const changes = { disabled: true, disabledMessage: storedDisabledMessage(message), updatedAt: requiredDateTime() };
      const disabled = mapUser(await patchExisting(users, userId, changes, options));
      if (disabled) endings.ended(disabled.id, options);
      return disabled;
    },
    async enable(userId) {
      requireUserId(userId, "enable");
      const changes = { disabled: false, disabledMessage: null, updatedAt: requiredDateTime() };
      return mapUser(await patchExisting(users, userId, changes, options));
    },
    // The address the account's email change waits to confirm; "" clears it.
    async updatePendingEmail(userId, pendingEmail) {
      const changes = { pendingEmail: text(pendingEmail) || null, updatedAt: requiredDateTime() };
      return mapUser(await patchExisting(users, userId, changes, options));
    },
    // The email changes to an address its link proved, confirmed and changed from now; another account's email is
    // refused.
    async updateEmail(userId, email) {
      const now = requiredDateTime();
      const changes = { email: text(email), pendingEmail: null, emailVerifiedAt: now, emailChangedAt: now, updatedAt: now };
      try {
        return mapUser(await patchExisting(users, userId, changes, options));
      } catch (error) {
        if (isDuplicateEntryError(error)) {
          throw new ConflictError("An account with this id or email already exists.", { code: "auth.local.accounts.exists", cause: error });
        }
        throw error;
      }
    }
  });
}

/**
 * Local auth's sessions. A revoke announces the account's ended login (loginEndings.js).
 * @param {import("@jskit-ai/resource-runtime/server/types").ResourceHandle} sessions
 * @param {object} options
 * @param {import("./loginEndings.js").LoginEndings} endings
 */
function sessionRecords(sessions, options, endings) {
  return Object.freeze({
    async create(input) {
      const record = sessionRecord(input);
      await sessions.create(record, { ...options, returning: "none" });
      return mapSession(record);
    },
    async findById(sessionId) {
      return mapSession(await findById(sessions, sessionId, options));
    },
    async findByTokenHash(tokenHash) {
      return mapSession(await findOne(sessions, "tokenHash", tokenHash, options));
    },
    async findByPreviousTokenHash(tokenHash) {
      return mapSession(await findOne(sessions, "previousTokenHash", tokenHash, options));
    },
    // An app session's refresh token rotates: the new hash replaces the current one, which becomes the previous.
    // Only while the session still holds the token being rotated (previousTokenHash), in the UPDATE itself: a refresh
    // that raced another with the same token and lost answers null, with nothing written.
    async rotateToken(sessionId, { tokenHash, previousTokenHash }) {
      const updatedAt = new Date().toISOString();
      return mapSession(await patchExisting(sessions, sessionId, { tokenHash, previousTokenHash, updatedAt },
        { ...options, onlyIf: { tokenHash: previousTokenHash } }));
    },
    // Only a session's purpose and expiry change, as when a magic-link session becomes a normal one.
    // updateOptions.onlyIf changes it only while it still has those values (userId, purpose, revokedAt: null), in
    // the UPDATE itself: a session that is missing or no longer matches answers null, with nothing written.
    async update(sessionId, { purpose, expiresAt, ...rest } = {}, { onlyIf } = {}) {
      if (Object.keys(rest).length > 0) {
        throw new TypeError("auth.local.sessions.update() changes a session's purpose and expiresAt only.");
      }
      const changes = { updatedAt: requiredDateTime() };
      if (purpose !== undefined) {
        changes.purpose = String(purpose || "normal");
      }
      if (expiresAt !== undefined) {
        changes.expiresAt = requiredDateTime(expiresAt);
      }
      if (onlyIf === undefined) {
        return mapSession(await patchExisting(sessions, sessionId, changes, options));
      }
      requireSessionConditions(onlyIf);
      return mapSession(await patchExisting(sessions, sessionId, changes, { ...options, onlyIf }));
    },
    // Only while the session is not yet revoked, in the UPDATE itself: of two revokes at once, on one server or two,
    // one writes revokedAt and announces the ended login; the other answers the session as it reads it, writing nothing.
    async revoke(sessionId) {
      const existing = await findById(sessions, sessionId, options);
      if (!existing || existing.revokedAt) {
        return mapSession(existing);
      }
      const revokedAt = requiredDateTime();
      const revoked = mapSession(await patchExisting(sessions, existing.id, { revokedAt, updatedAt: revokedAt },
        { ...options, onlyIf: { revokedAt: null } }));
      if (!revoked) {
        return mapSession(await findById(sessions, existing.id, options));
      }
      endings.ended(revoked.userId, options);
      return revoked;
    },
    // revokeOptions.exceptSessionId keeps that session.
    async revokeForUser(userId, revokeOptions = {}) {
      const owner = text(userId);
      if (!owner) {
        return 0;
      }
      const exceptSessionId = text(revokeOptions.exceptSessionId);
      const revokedAt = requiredDateTime();
      const count = await sessions.patchWhere(
        exceptSessionId ? { userId: owner, exceptId: exceptSessionId } : { userId: owner },
        { revokedAt, updatedAt: revokedAt },
        { ...options, onlyIf: { revokedAt: null }, returning: "count" }
      );
      if (count > 0) endings.ended(owner, options);
      return count;
    },
    async deleteExpired(now) {
      return sessions.deleteWhere({ expiresAtOrBefore: requiredDateTime(now) }, { ...options, returning: "count" });
    },
    async markSecondFactorProved(sessionId, secondFactorAt) {
      const at = requiredDateTime(secondFactorAt);
      return mapSession(await patchExisting(sessions, sessionId, { secondFactorAt: at, updatedAt: at }, options));
    },
    // Forgets every proof of the user's sessions, as when their second factor is removed; answers how many it changed.
    async clearSecondFactorForUser(userId) {
      const owner = text(userId);
      if (!owner) {
        return 0;
      }
      return sessions.patchWhere(
        { userId: owner, secondFactorProved: true },
        { secondFactorAt: null, updatedAt: requiredDateTime() },
        { ...options, returning: "count" }
      );
    },
    // The session seen again: when, and from where when the request said; a missing one changes nothing. Where it was
    // signed in from never changes.
    async touch(sessionId, { lastSeenAt, ip, userAgent } = {}) {
      const id = text(sessionId);
      if (!id) {
        return;
      }
      const changes = { lastSeenAt: requiredDateTime(lastSeenAt) };
      if (ip) {
        changes.ip = String(ip);
      }
      if (userAgent) {
        changes.userAgent = String(userAgent);
      }
      await sessions.patch(id, changes, { ...options, missing: "skip", returning: "none" });
    },
    // Every session of the user that is neither revoked nor expired, the newest first.
    async listForUser(userId) {
      const owner = text(userId);
      if (!owner.trim()) {
        throw new TypeError("auth.local.sessions.listForUser() takes the id of the account whose sessions it lists.");
      }
      const records = await sessions.queryAll({
        filters: { userId: owner, notRevoked: true, expiresAfter: requiredDateTime() },
        sort: ["-createdAt", "-id"]
      }, options);
      return records.map(mapSession);
    }
  });
}

/**
 * Local auth's password recovery tokens.
 * @param {import("@jskit-ai/resource-runtime/server/types").ResourceHandle} recovery
 * @param {object} options
 */
function recoveryRecords(recovery, options) {
  return Object.freeze({
    async create(input) {
      const record = recoveryRecord(input);
      await recovery.create(record, { ...options, returning: "none" });
      return mapRecovery(record);
    },
    async findByTokenHash(tokenHash) {
      return mapRecovery(await findOne(recovery, "tokenHash", tokenHash, options));
    },
    // The consumed token, or null when it is missing or already used: of two consumers at once, the one whose
    // conditional write lands first wins.
    async consume(tokenId) {
      const id = text(tokenId);
      if (!id) {
        return null;
      }
      const usedAt = requiredDateTime();
      return mapRecovery(await recovery.patch(id, { usedAt, updatedAt: usedAt }, {
        ...options,
        onlyIf: { usedAt: null },
        missing: "skip"
      }));
    },
    // The user's unused tokens of one kind (consumeOptions.idPrefix), never their others: a new sign-in link leaves
    // an open password reset usable, and the other way round.
    async consumeForUser(userId, { idPrefix } = {}) {
      requireIdPrefix(idPrefix);
      const owner = text(userId);
      if (!owner) {
        return 0;
      }
      const usedAt = requiredDateTime();
      return recovery.patchWhere({ userId: owner, idPrefix }, { usedAt, updatedAt: usedAt }, {
        ...options,
        onlyIf: { usedAt: null },
        returning: "count"
      });
    }
  });
}

/**
 * Local auth's pending provider sign-ins and links.
 * @param {import("@jskit-ai/resource-runtime/server/types").ResourceHandle} attempts
 * @param {object} options
 */
function oauthAttemptRecords(attempts, options) {
  return Object.freeze({
    async create(input) {
      const record = oauthAttemptRecord(input);
      await attempts.create(record, { ...options, returning: "none" });
      return mapOAuthAttempt(record);
    },
    // Only the request that locks the row and deletes it gets the attempt, so concurrent callbacks on several servers
    // cannot both use it: the others wait for the lock and then find no row. It runs in the backend's transaction.
    async take(browserKeyHash) {
      const id = text(browserKeyHash);
      const [record] = id ? await attempts.lockMany([id], { ...options, missing: "skip" }) : [];
      if (!record) {
        return null;
      }
      await attempts.delete(record.id, options);
      return mapOAuthAttempt(record);
    },
    async deleteExpired(now) {
      return attempts.deleteWhere({ expiresAtOrBefore: requiredDateTime(now) }, { ...options, returning: "count" });
    }
  });
}

/**
 * Local auth's failed sign-ins per account email.
 * @param {import("@jskit-ai/resource-runtime/server/types").ResourceHandle} failures
 * @param {object} options
 */
function signInFailureRecords(failures, options) {
  return Object.freeze({
    // Locks the email's record until the transaction ends, so concurrent failed sign-ins count one after another.
    async find(email) {
      const id = text(email);
      return id ? mapSignInFailures(await failures.lock(id, { ...options, missing: "skip" })) : null;
    },
    async save(input) {
      const email = text(input.email);
      const record = {
        failures: Number(input.failures || 0),
        lastFailedAt: requiredDateTime(input.lastFailedAt),
        lockedUntil: optionalDateTime(input.lockedUntil)
      };
      await replaceById(failures, email, record, options);
      return mapSignInFailures({ id: email, ...record });
    },
    async clear(email) {
      return deleteById(failures, email, options);
    },
    async deleteBefore(lastFailedAt) {
      return failures.deleteWhere({ lastFailedBefore: requiredDateTime(lastFailedAt) }, { ...options, returning: "count" });
    }
  });
}

/**
 * Local auth's registrations waiting for their email to be confirmed.
 * @param {import("@jskit-ai/resource-runtime/server/types").ResourceHandle} registrations
 * @param {object} options
 */
function registrationRecords(registrations, options) {
  return Object.freeze({
    async save(input) {
      const email = text(input.email);
      const record = registrationRecord(input);
      // One statement creates the registration or replaces its fields, so two first registrations at once both land
      // and the later one stays: the registrations table has no owners, so the email, its id, keys the upsert.
      await registrations.createMany([{ id: email, ...record }], { ...options, onConflict: { keys: ["id"], action: "merge" } });
      return mapRegistration({ id: email, ...record });
    },
    async findByEmail(email) {
      return mapRegistration(await findById(registrations, email, options));
    },
    // Locks the email's registration until the transaction ends, so concurrent code guesses count one after another.
    async lock(email) {
      const id = text(email);
      return id ? mapRegistration(await registrations.lock(id, { ...options, missing: "skip" })) : null;
    },
    async findByTokenHash(tokenHash) {
      return mapRegistration(await findOne(registrations, "tokenHash", tokenHash, options));
    },
    async delete(email) {
      return deleteById(registrations, email, options);
    },
    async deleteExpired(now) {
      return registrations.deleteWhere({ expiresAtOrBefore: requiredDateTime(now) }, { ...options, returning: "count" });
    }
  });
}

/**
 * @typedef {object} LocalAuthHandles The handles of the tables the database backend feature owns, by resource name.
 * @property {import("@jskit-ai/resource-runtime/server/types").ResourceHandle} localAuthUsers
 * @property {import("@jskit-ai/resource-runtime/server/types").ResourceHandle} localAuthSessions
 * @property {import("@jskit-ai/resource-runtime/server/types").ResourceHandle} localAuthRecovery
 * @property {import("@jskit-ai/resource-runtime/server/types").ResourceHandle} localAuthOAuthAttempts
 * @property {import("@jskit-ai/resource-runtime/server/types").ResourceHandle} localAuthSignInFailures
 * @property {import("@jskit-ai/resource-runtime/server/types").ResourceHandle} localAuthRegistrations
 * @property {import("@jskit-ai/resource-runtime/server/types").ResourceHandle} localAuthSecondFactors
 * @property {import("@jskit-ai/resource-runtime/server/types").ResourceHandle} localAuthUsedPasses
 */

/**
 * Local auth's records, every call in the given options' transaction.
 * @param {LocalAuthHandles} resources
 * @param {import("./identityStore.js").IdentityStore} identities
 * @param {object} options
 */
/**
 * Deletes an account and everything that belongs to it, in the call's transaction: its sessions and app tokens,
 * recovery links, linked identities and second factor, the sign-in failures and pending registration of its email,
 * then the account. Answers whether this call deleted it: of two deletes at once, on one server or two, only one
 * answers true. The foreign keys cascade too; deleting each explicitly keeps a
 * database that does not enforce them (SQLite by default) as clean.
 * @param {LocalAuthHandles} resources
 * @param {import("./identityStore.js").IdentityStore} identities
 * @param {string} userId
 * @param {object} options
 * @param {import("./loginEndings.js").LoginEndings} endings
 */
async function deleteAccount(resources, identities, userId, options, endings) {
  const user = await findById(resources.localAuthUsers, userId, options);
  if (!user) {
    return false;
  }
  await resources.localAuthSessions.deleteWhere({ userId: user.id }, { ...options, returning: "count" });
  await resources.localAuthRecovery.deleteWhere({ userId: user.id }, { ...options, returning: "count" });
  await identities.deleteAllForUser(user.id, options);
  await deleteById(resources.localAuthSecondFactors, user.id, options);
  await deleteById(resources.localAuthSignInFailures, user.email, options);
  await deleteById(resources.localAuthRegistrations, user.email, options);
  const deleted = (await deleteById(resources.localAuthUsers, user.id, options)) > 0;
  if (deleted) endings.ended(user.id, options);
  return deleted;
}

function createRecords(resources, identities, options, endings) {
  return Object.freeze({
    users: Object.freeze({
      ...userRecords(resources.localAuthUsers, options, endings),
      delete: (userId) => deleteAccount(resources, identities, String(userId || ""), options, endings)
    }),
    sessions: sessionRecords(resources.localAuthSessions, options, endings),
    recovery: recoveryRecords(resources.localAuthRecovery, options),
    identities: Object.freeze({
      create: (input) => identities.create(input, options),
      findByProviderSubject: (provider, providerSubject) => identities.findByProviderSubject(provider, providerSubject, options),
      listForUser: (userId) => identities.listForUser(userId, options),
      deleteForUser: (userId, provider) => identities.deleteForUser(userId, provider, options)
    }),
    oauthAttempts: oauthAttemptRecords(resources.localAuthOAuthAttempts, options),
    signInFailures: signInFailureRecords(resources.localAuthSignInFailures, options),
    registrations: registrationRecords(resources.localAuthRegistrations, options),
    secondFactors: secondFactorRecords(resources.localAuthSecondFactors, options),
    passes: usedPassRecords(resources.localAuthUsedPasses, options)
  });
}

/**
 * The `auth.local.backend` that keeps local auth's records in the database: each withTransaction opens one
 * transaction on the records' handles, runs it again whole on a deadlock, and hands the callback the records in it;
 * withRecords hands it the records outside a transaction, each call a statement of its own.
 * A failed callback rejects with the callback's own error (an AppError stays one); a failed commit rejects with
 * json-rest-api's RestApiWriteError. Every call runs in the feature's system context.
 * @param {object} dependencies
 * @param {LocalAuthHandles} dependencies.resources
 * @param {import("./identityStore.js").IdentityStore} dependencies.identities
 * @param {object} dependencies.context The feature's system context.
 * @param {import("./loginEndings.js").LoginEndings} [dependencies.endings] Announces the logins a write ended.
 */
function createLocalDbBackend({ resources, identities, context, endings = NO_LOGIN_ENDINGS }) {
  const run = (callback) => resources.localAuthUsers.withTransaction({ context },
    (txOptions) => callback(createRecords(resources, identities, txOptions, endings)));

  // Two first failed sign-ins of one email at once both find no failure record and both create it, and the loser
  // fails with a duplicate entry. Its transaction rolled back whole, so the sign-in runs once more and then counts
  // its failure on the winner's row. Two first accounts at once (users.createFirst) end the same way: the run again
  // finds the winner's account.
  async function withTransaction(callback) {
    try {
      return await run(callback);
    } catch (error) {
      if (error?.transactionOutcome !== "rolledBack" || !isDuplicateEntryError(error)) {
        throw error;
      }
      return run(callback);
    }
  }

  // A request's reads, each on its own with no transaction around them.
  function withRecords(callback) {
    return callback(createRecords(resources, identities, { context }, endings));
  }

  return Object.freeze({
    tables: TABLES,
    withTransaction,
    withRecords
  });
}

/**
 * The owner APIs of local auth's accounts, sessions and recovery tokens, for
 * application code that works with them beside local auth: the
 * `auth.local.accounts`, `auth.local.sessions` and `auth.local.recovery`
 * capabilities. Each call takes the call's options last and runs in their
 * transaction (one a handle's withTransaction opened), or on its own, always
 * in the feature's system context: local sign-in writes its own records.
 * @param {object} dependencies
 * @param {LocalAuthHandles} dependencies.resources
 * @param {import("./identityStore.js").IdentityStore} dependencies.identities
 * @param {object} dependencies.context The feature's system context.
 * @param {import("./loginEndings.js").LoginEndings} [dependencies.endings] Announces the logins a write ended, once
 *   the caller's transaction commits.
 */
function createLocalDbOwners({ resources, identities, context, endings = NO_LOGIN_ENDINGS }) {
  const records = (options) => createRecords(resources, identities, { ...passedOn(options), context }, endings);

  // An email is kept and found as local sign-in keeps it: trimmed and in lower case.
  const accounts = Object.freeze({
    create: (input, options = {}) => records(options).users.create({ ...input, email: normalizeEmail(input?.email) }),
    findById: (userId, options = {}) => records(options).users.findById(userId),
    findByEmail: (email, options = {}) => records(options).users.findByEmail(normalizeEmail(email)),
    updatePassword: (userId, passwordRecord, options = {}) => records(options).users.updatePassword(userId, passwordRecord),
    updateProfile: (userId, updates, options = {}) => records(options).users.updateProfile(userId, updates),
    markEmailVerified: (userId, options = {}) => records(options).users.markEmailVerified(userId),
    // Refuses the account's sign-ins and sessions until enable; a sign-in that proves who it is is told the message.
    disable: (userId, { message } = {}, options = {}) => records(options).users.disable(userId, { message }),
    enable: (userId, options = {}) => records(options).users.enable(userId)
  });
  const sessions = Object.freeze({
    create: (input, options = {}) => records(options).sessions.create(input),
    // options.onlyIf (userId, purpose, revokedAt) changes the session only while it still matches, or answers null.
    update: (sessionId, changes, { onlyIf, ...options } = {}) => records(options).sessions.update(sessionId, changes, { onlyIf }),
    revoke: (sessionId, options = {}) => records(options).sessions.revoke(sessionId),
    // options.exceptSessionId keeps that session.
    revokeForUser: (userId, { exceptSessionId, ...options } = {}) => records(options).sessions.revokeForUser(userId, { exceptSessionId }),
    // The account's live sessions, the newest first, each with where (ip, userAgent) and when (lastSeenAt) it was
    // last seen, and where it was signed in from (signInIp, signInUserAgent).
    listForUser: (userId, options = {}) => records(options).sessions.listForUser(userId),
    deleteExpired: (now, options = {}) => records(options).sessions.deleteExpired(now)
  });
  const recovery = Object.freeze({
    create: (input, options = {}) => records(options).recovery.create(input),
    findByTokenHash: (tokenHash, options = {}) => records(options).recovery.findByTokenHash(tokenHash),
    consume: (tokenId, options = {}) => records(options).recovery.consume(tokenId),
    // options.idPrefix names the kind of token consumed, such as "rec_" for a password reset's.
    consumeForUser: (userId, { idPrefix, ...options } = {}) => records(options).recovery.consumeForUser(userId, { idPrefix })
  });

  return Object.freeze({
    accounts,
    sessions,
    recovery
  });
}

export { TABLES as LOCAL_AUTH_DB_TABLES, INFRASTRUCTURE_TABLES as LOCAL_AUTH_INFRASTRUCTURE_TABLES, createLocalDbBackend, createLocalDbOwners };
