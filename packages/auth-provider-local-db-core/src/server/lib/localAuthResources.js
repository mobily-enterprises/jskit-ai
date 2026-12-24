import { defineTableResource } from "@jskit-ai/resource-core/shared/tableResource";

// Local sign-in's tables, each owned by the database backend feature. The rows are sign-in state read before anyone
// is known (an account by email, a session or recovery token by its hash), so every table is public: no workspace or
// user owns a row, and only the owner feature's code reads or writes them. Text is kept exactly as written (noTrim),
// and every timestamp is written as a UTC database date-time.

const text = Object.freeze({ type: "string", noTrim: true });
const searchableText = Object.freeze({ ...text, search: true });
const dateTime = Object.freeze({ type: "dateTime", storage: Object.freeze({ writeSerializer: "datetime-utc" }) });
const optionalDateTime = Object.freeze({ ...dateTime, nullable: true });
const password = Object.freeze({
  passwordAlgorithm: text,
  passwordVersion: text,
  passwordSalt: text,
  passwordHash: text
});
// Rows that expire by a time, inclusive.
const expiresAtOrBefore = Object.freeze({ type: "dateTime", actualField: "expiresAt", filterOperator: "<=" });

// Rows whose id starts with the text, compared as the column compares text and never as a LIKE pattern, which would
// read the `_` of a prefix such as `rec_` as any character.
function idStartsWith(query, prefix, { column }) {
  query.whereRaw("substr(??, 1, ?) = ?", [column("id"), prefix.length, prefix]);
}

// Sessions that proved their account's second factor.
function hasSecondFactorAt(query, _proved, { column }) {
  query.whereNotNull(column("secondFactorAt"));
}

// Sessions nobody ended.
function hasNoRevokedAt(query, _notRevoked, { column }) {
  query.whereNull(column("revokedAt"));
}

// auth_local_users: one row per local account, keyed by its text id.
const localAuthUserResource = defineTableResource({
  name: "localAuthUsers",
  tableName: "auth_local_users",
  ownership: "public",
  schema: {
    email: searchableText,
    displayName: text,
    ...password,
    disabled: { type: "boolean" },
    disabledMessage: { ...text, nullable: true },
    createdAt: dateTime,
    updatedAt: dateTime,
    emailVerifiedAt: optionalDateTime,
    pendingEmail: { ...text, nullable: true },
    // When the password was last reset or changed, and the email last changed to a confirmed address: null when
    // unknown.
    passwordChangedAt: optionalDateTime,
    emailChangedAt: optionalDateTime,
    // True on the account created as the app's first (users.createFirst), null on every other: a unique column, so
    // only one account is ever the first.
    firstAccount: { type: "boolean", nullable: true }
  }
});

// auth_local_sessions: a signed-in browser's session, found by the hash of its token.
const localAuthSessionResource = defineTableResource({
  name: "localAuthSessions",
  tableName: "auth_local_sessions",
  ownership: "public",
  foreignKeys: [{ columns: ["userId"], referencedTableName: "auth_local_users" }],
  schema: {
    userId: searchableText,
    tokenHash: searchableText,
    // The refresh token's hash before its last rotation (app sessions): null until it rotates.
    previousTokenHash: { ...searchableText, nullable: true },
    purpose: text,
    expiresAt: dateTime,
    revokedAt: optionalDateTime,
    secondFactorAt: optionalDateTime,
    // Where and when the session was last seen: null when unknown.
    ip: { ...text, nullable: true },
    userAgent: { ...text, nullable: true },
    lastSeenAt: optionalDateTime,
    // Where the session was signed in from, written once: null when unknown.
    signInIp: { ...text, nullable: true },
    signInUserAgent: { ...text, nullable: true },
    createdAt: dateTime,
    updatedAt: dateTime
  },
  searchSchema: {
    // Every session of a user but one.
    exceptId: { type: "string", actualField: "id", filterOperator: "!=" },
    expiresAtOrBefore,
    // Sessions that have not expired by then.
    expiresAfter: { type: "dateTime", actualField: "expiresAt", filterOperator: ">" },
    notRevoked: { type: "boolean", applyFilter: hasNoRevokedAt },
    secondFactorProved: { type: "boolean", applyFilter: hasSecondFactorAt }
  }
});

// auth_local_recovery: a password recovery token, found by its hash and used once.
const localAuthRecoveryResource = defineTableResource({
  name: "localAuthRecovery",
  tableName: "auth_local_recovery",
  ownership: "public",
  foreignKeys: [{ columns: ["userId"], referencedTableName: "auth_local_users" }],
  schema: {
    userId: searchableText,
    tokenHash: searchableText,
    expiresAt: dateTime,
    usedAt: optionalDateTime,
    createdAt: dateTime,
    updatedAt: dateTime
  },
  searchSchema: {
    // One kind of token, such as a password reset's (`rec_`).
    idPrefix: { type: "string", applyFilter: idStartsWith }
  }
});

// auth_local_oauth_attempts: one pending provider sign-in or link, keyed by the hash of the starting browser's key.
const localAuthOAuthAttemptResource = defineTableResource({
  name: "localAuthOAuthAttempts",
  tableName: "auth_local_oauth_attempts",
  idProperty: "browser_key_hash",
  ownership: "public",
  schema: {
    provider: text,
    intent: text,
    userId: { ...text, nullable: true },
    state: text,
    nonce: text,
    codeVerifier: text,
    returnTo: text,
    // The invitation a sign-in started from, for its end; null for one started without.
    invitationToken: { ...text, nullable: true },
    // The hash of the first account's setup code a sign-in started with; null for one started without.
    setupCodeHash: { ...text, nullable: true },
    expiresAt: dateTime,
    createdAt: dateTime
  },
  searchSchema: {
    expiresAtOrBefore
  }
});

// auth_local_sign_in_failures: an account email's recent failed sign-ins, keyed by the email.
const localAuthSignInFailureResource = defineTableResource({
  name: "localAuthSignInFailures",
  tableName: "auth_local_sign_in_failures",
  idProperty: "email",
  ownership: "public",
  schema: {
    failures: { type: "integer" },
    lastFailedAt: dateTime,
    lockedUntil: optionalDateTime
  },
  searchSchema: {
    lastFailedBefore: { type: "dateTime", actualField: "lastFailedAt", filterOperator: "<" }
  }
});

// auth_local_registrations: a registration waiting for its email to be confirmed, keyed by the email, with the hashes
// of its link's code, its 8-character confirmation code (letters and digits) and its browser's pending-registration
// handle.
const localAuthRegistrationResource = defineTableResource({
  name: "localAuthRegistrations",
  tableName: "auth_local_registrations",
  idProperty: "email",
  ownership: "public",
  schema: {
    displayName: text,
    ...password,
    invitationToken: { ...text, nullable: true },
    invitationSource: { ...text, nullable: true },
    tokenHash: searchableText,
    handleHash: text,
    codeHash: text,
    codeFailures: { type: "integer" },
    createdAt: dateTime,
    expiresAt: dateTime
  },
  searchSchema: {
    expiresAtOrBefore
  }
});

// auth_local_second_factors: an account's authenticator, keyed by the account's id; its secret is sealed with the
// application's key and its recovery codes are kept as keyed hashes, comma-separated.
const localAuthSecondFactorResource = defineTableResource({
  name: "localAuthSecondFactors",
  tableName: "auth_local_second_factors",
  idProperty: "user_id",
  ownership: "public",
  foreignKeys: [{ columns: ["id"], referencedTableName: "auth_local_users" }],
  schema: {
    secretSealed: text,
    confirmedAt: optionalDateTime,
    lastUsedStep: { type: "integer" },
    recoveryCodeHashes: text,
    failures: { type: "integer" },
    lastFailedAt: optionalDateTime,
    lockedUntil: optionalDateTime,
    createdAt: dateTime,
    updatedAt: dateTime
  }
});

// auth_local_used_passes: a one-time sign-in pass already used, keyed by the hash of its id, until it expires.
const localAuthUsedPassResource = defineTableResource({
  name: "localAuthUsedPasses",
  tableName: "auth_local_used_passes",
  ownership: "public",
  schema: {
    expiresAt: dateTime,
    createdAt: dateTime
  },
  searchSchema: {
    expiresAtOrBefore
  }
});

const LOCAL_AUTH_RESOURCES = Object.freeze([
  localAuthUserResource,
  localAuthSessionResource,
  localAuthRecoveryResource,
  localAuthOAuthAttemptResource,
  localAuthSignInFailureResource,
  localAuthRegistrationResource,
  localAuthSecondFactorResource,
  localAuthUsedPassResource
]);

export {
  LOCAL_AUTH_RESOURCES,
  localAuthOAuthAttemptResource,
  localAuthRecoveryResource,
  localAuthRegistrationResource,
  localAuthSecondFactorResource,
  localAuthSessionResource,
  localAuthSignInFailureResource,
  localAuthUsedPassResource,
  localAuthUserResource
};
