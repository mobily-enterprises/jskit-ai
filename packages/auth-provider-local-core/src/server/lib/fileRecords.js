// The local file backend's records: one line per record, `type:v1:` then its
// fields, with free text base64url-encoded so it cannot contain the separator.

function encodeField(value) {
  return Buffer.from(String(value ?? ""), "utf8").toString("base64url");
}

function decodeField(value) {
  return Buffer.from(String(value || ""), "base64url").toString("utf8");
}

const PASSWORD_FIELDS = Object.freeze(["algorithm", "version", "salt", "hash"]);

/** True for a record of the four plain password fields alone, none holding the separator: scrypt's, or NO_PASSWORD. */
function isPlainPasswordRecord(record) {
  return Boolean(record) && typeof record === "object" && !Array.isArray(record) &&
    Object.keys(record).every((key) => PASSWORD_FIELDS.includes(key)) &&
    PASSWORD_FIELDS.every((key) => {
      const value = record[key] ?? "";
      return typeof value === "string" && !value.includes(":");
    });
}

/**
 * A password record as the file's fields: the four plain fields as they are, then "". Any other record a custom
 * password strategy answers (a string such as a bcrypt or argon2 hash, or an object of its own) is kept whole, as
 * encoded JSON in the fifth field, with the four left empty.
 * @param {unknown} record
 */
function passwordFields(record) {
  if (isPlainPasswordRecord(record)) {
    return [...PASSWORD_FIELDS.map((key) => record[key] ?? ""), ""];
  }
  return ["", "", "", "", encodeField(JSON.stringify(record ?? null))];
}

/** The password record the file's fields hold: see passwordFields. */
function passwordFromFields(algorithm, version, salt, hash, custom) {
  return custom ? JSON.parse(decodeField(custom)) : { algorithm, version, salt, hash };
}

function splitLine(line, expectedType) {
  const parts = String(line || "").split(":");
  if (parts[0] !== expectedType || parts[1] !== "v1") {
    throw new Error(`Invalid ${expectedType} record.`);
  }
  return parts;
}

function parseUsers(content) {
  const users = [];
  for (const line of String(content || "").split("\n").filter(Boolean)) {
    const parts = splitLine(line, "user");
    // Twelve fields, thirteen since an account keeps its waiting email change, fifteen since it keeps when its
    // password and email last changed, sixteen since it keeps when its address was confirmed, or seventeen since it
    // keeps a custom password strategy's record whole.
    if (![12, 13, 15, 16, 17].includes(parts.length)) {
      throw new Error("Invalid user record field count.");
    }
    users.push({
      id: parts[2],
      email: decodeField(parts[3]),
      displayName: decodeField(parts[4]),
      password: passwordFromFields(parts[5], parts[6], parts[7], parts[8], parts[16]),
      createdAt: decodeField(parts[9]),
      updatedAt: decodeField(parts[10]),
      disabled: parts[11] === "1",
      pendingEmail: decodeField(parts[12]),
      passwordChangedAt: decodeField(parts[13]),
      emailChangedAt: decodeField(parts[14]),
      emailVerifiedAt: decodeField(parts[15])
    });
  }
  return users;
}

function serializeUsers(users) {
  return [...users]
    .sort((left, right) => String(left.id).localeCompare(String(right.id)))
    .map((user) => {
      const [algorithm, version, salt, hash, customPassword] = passwordFields(user.password);
      return [
        "user",
        "v1",
        user.id,
        encodeField(user.email),
        encodeField(user.displayName),
        algorithm,
        version,
        salt,
        hash,
        encodeField(user.createdAt),
        encodeField(user.updatedAt),
        user.disabled ? "1" : "0",
        encodeField(user.pendingEmail),
        encodeField(user.passwordChangedAt),
        encodeField(user.emailChangedAt),
        encodeField(user.emailVerifiedAt),
        customPassword
      ].join(":");
    })
    .join("\n") + (users.length > 0 ? "\n" : "");
}

function parseSessions(content) {
  const sessions = [];
  for (const line of String(content || "").split("\n").filter(Boolean)) {
    const parts = splitLine(line, "session");
    // A session written before second factors has no tenth field: it has not proved one. One written before sessions
    // kept where they were seen has no eleventh to thirteenth: nobody knows where or when it was last seen. One written
    // before sessions kept where they were signed in from has no fourteenth and fifteenth: nobody knows. One written
    // before app sessions rotated their refresh token has no sixteenth: it never rotated.
    if (![9, 10, 13, 15, 16].includes(parts.length)) {
      throw new Error("Invalid session record field count.");
    }
    sessions.push({
      id: parts[2],
      userId: parts[3],
      tokenHash: parts[4],
      purpose: parts[5] || "normal",
      createdAt: decodeField(parts[6]),
      expiresAt: decodeField(parts[7]),
      revokedAt: decodeField(parts[8] || ""),
      secondFactorAt: decodeField(parts[9] || ""),
      ip: decodeField(parts[10] || ""),
      userAgent: decodeField(parts[11] || ""),
      lastSeenAt: decodeField(parts[12] || ""),
      signInIp: decodeField(parts[13] || ""),
      signInUserAgent: decodeField(parts[14] || ""),
      previousTokenHash: decodeField(parts[15] || "")
    });
  }
  return sessions;
}

function serializeSessions(sessions) {
  return [...sessions]
    .sort((left, right) => String(left.id).localeCompare(String(right.id)))
    .map((session) =>
      [
        "session",
        "v1",
        session.id,
        session.userId,
        session.tokenHash,
        session.purpose || "normal",
        encodeField(session.createdAt),
        encodeField(session.expiresAt),
        encodeField(session.revokedAt || ""),
        encodeField(session.secondFactorAt || ""),
        encodeField(session.ip || ""),
        encodeField(session.userAgent || ""),
        encodeField(session.lastSeenAt || ""),
        encodeField(session.signInIp || ""),
        encodeField(session.signInUserAgent || ""),
        encodeField(session.previousTokenHash || "")
      ].join(":")
    )
    .join("\n") + (sessions.length > 0 ? "\n" : "");
}

function parseRecovery(content) {
  const records = [];
  for (const line of String(content || "").split("\n").filter(Boolean)) {
    const parts = splitLine(line, "recovery");
    if (parts.length !== 8) {
      throw new Error("Invalid recovery record field count.");
    }
    records.push({
      id: parts[2],
      userId: parts[3],
      tokenHash: parts[4],
      createdAt: decodeField(parts[5]),
      expiresAt: decodeField(parts[6]),
      usedAt: decodeField(parts[7] || "")
    });
  }
  return records;
}

function serializeRecovery(records) {
  return [...records]
    .sort((left, right) => String(left.id).localeCompare(String(right.id)))
    .map((record) =>
      [
        "recovery",
        "v1",
        record.id,
        record.userId,
        record.tokenHash,
        encodeField(record.createdAt),
        encodeField(record.expiresAt),
        encodeField(record.usedAt || "")
      ].join(":")
    )
    .join("\n") + (records.length > 0 ? "\n" : "");
}

function parseIdentities(content) {
  const identities = [];
  for (const line of String(content || "").split("\n").filter(Boolean)) {
    const parts = splitLine(line, "identity");
    if (parts.length !== 7) {
      throw new Error("Invalid identity record field count.");
    }
    identities.push({
      userId: parts[2],
      provider: parts[3],
      providerSubject: decodeField(parts[4]),
      email: decodeField(parts[5]),
      createdAt: decodeField(parts[6])
    });
  }
  return identities;
}

function serializeIdentities(identities) {
  return [...identities]
    .sort((left, right) =>
      `${left.provider}:${left.providerSubject}`.localeCompare(`${right.provider}:${right.providerSubject}`))
    .map((identity) =>
      [
        "identity",
        "v1",
        identity.userId,
        identity.provider,
        encodeField(identity.providerSubject),
        encodeField(identity.email),
        encodeField(identity.createdAt)
      ].join(":")
    )
    .join("\n") + (identities.length > 0 ? "\n" : "");
}

function parseOAuthAttempts(content) {
  const attempts = [];
  for (const line of String(content || "").split("\n").filter(Boolean)) {
    const parts = splitLine(line, "oauth_attempt");
    // Twelve fields, thirteen since an attempt keeps the invitation its sign-in started from, and fourteen since it
    // keeps the hash of the first account's setup code it started with.
    if (parts.length < 12 || parts.length > 14) {
      throw new Error("Invalid OAuth attempt record field count.");
    }
    attempts.push({
      browserKeyHash: parts[2],
      provider: parts[3],
      intent: parts[4],
      userId: parts[5],
      state: parts[6],
      nonce: parts[7],
      codeVerifier: parts[8],
      returnTo: decodeField(parts[9]),
      createdAt: decodeField(parts[10]),
      expiresAt: decodeField(parts[11]),
      invitationToken: decodeField(parts[12]),
      setupCodeHash: decodeField(parts[13])
    });
  }
  return attempts;
}

function serializeOAuthAttempts(attempts) {
  return [...attempts]
    .sort((left, right) => String(left.browserKeyHash).localeCompare(String(right.browserKeyHash)))
    .map((attempt) =>
      [
        "oauth_attempt",
        "v1",
        attempt.browserKeyHash,
        attempt.provider,
        attempt.intent,
        attempt.userId,
        attempt.state,
        attempt.nonce,
        attempt.codeVerifier,
        encodeField(attempt.returnTo),
        encodeField(attempt.createdAt),
        encodeField(attempt.expiresAt),
        encodeField(attempt.invitationToken),
        encodeField(attempt.setupCodeHash)
      ].join(":")
    )
    .join("\n") + (attempts.length > 0 ? "\n" : "");
}

function parseSignInFailures(content) {
  const records = [];
  for (const line of String(content || "").split("\n").filter(Boolean)) {
    const parts = splitLine(line, "sign_in_failure");
    if (parts.length !== 6) {
      throw new Error("Invalid sign-in failure record field count.");
    }
    records.push({
      email: decodeField(parts[2]),
      failures: Number(parts[3]),
      lastFailedAt: decodeField(parts[4]),
      lockedUntil: decodeField(parts[5] || "")
    });
  }
  return records;
}

function serializeSignInFailures(records) {
  return [...records]
    .sort((left, right) => String(left.email).localeCompare(String(right.email)))
    .map((record) =>
      [
        "sign_in_failure",
        "v1",
        encodeField(record.email),
        String(record.failures),
        encodeField(record.lastFailedAt),
        encodeField(record.lockedUntil || "")
      ].join(":")
    )
    .join("\n") + (records.length > 0 ? "\n" : "");
}

// An account's second factor: its sealed authenticator secret, when the first code confirmed it ("" while it is being
// set up), the step of the last code accepted, the hashes of its unused recovery codes (comma-separated), and its
// failed attempts as sign-in failures count them.
function parseSecondFactors(content) {
  const records = [];
  for (const line of String(content || "").split("\n").filter(Boolean)) {
    const parts = splitLine(line, "second_factor");
    if (parts.length !== 12) {
      throw new Error("Invalid second factor record field count.");
    }
    records.push({
      userId: parts[2],
      secretSealed: parts[3],
      confirmedAt: decodeField(parts[4]),
      lastUsedStep: Number(parts[5]),
      recoveryCodes: parts[6] ? parts[6].split(",") : [],
      failures: Number(parts[7]),
      lastFailedAt: decodeField(parts[8]),
      lockedUntil: decodeField(parts[9]),
      createdAt: decodeField(parts[10]),
      updatedAt: decodeField(parts[11])
    });
  }
  return records;
}

function serializeSecondFactors(records) {
  return [...records]
    .sort((left, right) => String(left.userId).localeCompare(String(right.userId)))
    .map((record) =>
      [
        "second_factor",
        "v1",
        record.userId,
        record.secretSealed,
        encodeField(record.confirmedAt || ""),
        String(record.lastUsedStep || 0),
        record.recoveryCodes.join(","),
        String(record.failures || 0),
        encodeField(record.lastFailedAt || ""),
        encodeField(record.lockedUntil || ""),
        encodeField(record.createdAt),
        encodeField(record.updatedAt)
      ].join(":")
    )
    .join("\n") + (records.length > 0 ? "\n" : "");
}

// A registration waiting for its email to be confirmed; the invitation fields
// are empty when it came without one. Thirteen fields, sixteen since a
// registration keeps the hashes of its pending-registration handle and
// confirmation code, and the code's wrong guesses; a shorter line has neither,
// so it confirms only by its link. Seventeen since it keeps a custom password
// strategy's record whole.
function parseRegistrations(content) {
  const records = [];
  for (const line of String(content || "").split("\n").filter(Boolean)) {
    const parts = splitLine(line, "registration");
    if (![13, 16, 17].includes(parts.length)) {
      throw new Error("Invalid registration record field count.");
    }
    const invitationToken = decodeField(parts[8]);
    records.push({
      email: decodeField(parts[2]),
      displayName: decodeField(parts[3]),
      password: passwordFromFields(parts[4], parts[5], parts[6], parts[7], parts[16]),
      invitation: invitationToken ? { token: invitationToken, source: decodeField(parts[9]) } : null,
      tokenHash: parts[10],
      createdAt: decodeField(parts[11]),
      expiresAt: decodeField(parts[12]),
      handleHash: parts[13] || "",
      codeHash: parts[14] || "",
      codeFailures: Number(parts[15] || 0)
    });
  }
  return records;
}

function serializeRegistrations(records) {
  return [...records]
    .sort((left, right) => String(left.email).localeCompare(String(right.email)))
    .map((record) => {
      const [algorithm, version, salt, hash, customPassword] = passwordFields(record.password);
      return [
        "registration",
        "v1",
        encodeField(record.email),
        encodeField(record.displayName),
        algorithm,
        version,
        salt,
        hash,
        encodeField(record.invitation?.token || ""),
        encodeField(record.invitation?.source || ""),
        record.tokenHash,
        encodeField(record.createdAt),
        encodeField(record.expiresAt),
        record.handleHash || "",
        record.codeHash || "",
        String(Number(record.codeFailures || 0)),
        customPassword
      ].join(":");
    })
    .join("\n") + (records.length > 0 ? "\n" : "");
}

// A used one-time pass: the hash of its id, and until when it is kept.
function parsePasses(content) {
  const records = [];
  for (const line of String(content || "").split("\n").filter(Boolean)) {
    const parts = splitLine(line, "pass");
    if (parts.length !== 4) {
      throw new Error("Invalid pass record field count.");
    }
    records.push({
      id: parts[2],
      expiresAt: decodeField(parts[3])
    });
  }
  return records;
}

function serializePasses(records) {
  return [...records]
    .sort((left, right) => String(left.id).localeCompare(String(right.id)))
    .map((record) => ["pass", "v1", record.id, encodeField(record.expiresAt)].join(":"))
    .join("\n") + (records.length > 0 ? "\n" : "");
}

export {
  parseIdentities,
  parseOAuthAttempts,
  parsePasses,
  parseRecovery,
  parseRegistrations,
  parseSecondFactors,
  parseSessions,
  parseSignInFailures,
  parseUsers,
  serializeIdentities,
  serializeOAuthAttempts,
  serializePasses,
  serializeRecovery,
  serializeRegistrations,
  serializeSecondFactors,
  serializeSessions,
  serializeSignInFailures,
  serializeUsers
};
