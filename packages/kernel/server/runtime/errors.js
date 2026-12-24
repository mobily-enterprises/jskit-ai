import { normalizeObjectInput } from "../../shared/validators/inputNormalization.js";

export class AppError extends Error {
  constructor(status, message, options = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "AppError";
    this.status = Number(status) || 500;
    this.statusCode = this.status;
    this.code = options.code || "APP_ERROR";
    /** The values the code's sentence needs ({ min: 8 }), so a client can show the code in the user's language; message stays the English text. */
    this.params = normalizeObjectInput(options.params);
    // A per-sentence code for errors that must keep a shared code callers branch on.
    if (options.messageCode) {
      this.messageCode = String(options.messageCode);
      this.messageParams = normalizeObjectInput(options.messageParams);
    }
    this.details = options.details;
    this.headers = options.headers || {};
  }
}

export class DomainError extends AppError {
  constructor(status, message, options = {}) {
    super(status, message, {
      ...options,
      code: options.code || "domain_error"
    });
    this.name = "DomainError";
  }
}

export class DomainValidationError extends DomainError {
  constructor(details, options = {}) {
    super(422, options.message || "Domain validation failed.", {
      ...options,
      code: options.code || "domain_validation_failed",
      details
    });
    this.name = "DomainValidationError";
  }
}

export class ConflictError extends DomainError {
  constructor(message = "Conflict.", options = {}) {
    super(409, message, {
      ...options,
      code: options.code || "conflict"
    });
    this.name = "ConflictError";
  }
}

export class NotFoundError extends DomainError {
  constructor(message = "Not found.", options = {}) {
    super(404, message, {
      ...options,
      code: options.code || "not_found"
    });
    this.name = "NotFoundError";
  }
}

export function isAppError(error) {
  return error instanceof AppError;
}

// The refusals a database makes of a transaction for a concurrent one, after which the same request can be tried
// again: a deadlock, a lock wait that timed out, a row changed since the transaction's snapshot (MariaDB's
// "Record has changed since last read"), a serialization failure, a locked SQLite database.
const CONCURRENCY_CODES = new Set(["ER_CHECKREAD", "ER_LOCK_DEADLOCK", "ER_LOCK_WAIT_TIMEOUT", "40001", "40P01", "55P03", "SQLITE_BUSY"]);
const CONCURRENCY_ERRNOS = new Set([1020, 1205, 1213]);
// A duplicate key, of a unique index or the primary key: another record already holds the value. PostgreSQL's
// unique_violation, MySQL's and MariaDB's ER_DUP_ENTRY (errno 1062), better-sqlite3's unique and primary key codes.
const DUPLICATE_CODES = new Set(["23505", "ER_DUP_ENTRY", "SQLITE_CONSTRAINT_UNIQUE", "SQLITE_CONSTRAINT_PRIMARYKEY"]);
const DUPLICATE_ERRNO = 1062;

// A database driver's own error: MySQL's and MariaDB's (sqlMessage, sqlState, sql, ER_ codes), Postgres's (severity
// and routine) and SQLite's (SQLITE_ codes).
function isDriverError(error) {
  const code = String(error.code ?? "");
  return typeof error.sqlMessage === "string" || typeof error.sqlState === "string" || typeof error.sql === "string" ||
    /^(ER_|SQLITE_)/u.test(code) || (typeof error.severity === "string" && typeof error.routine === "string");
}

// The first database driver's error in the error's cause chain. An AppError is an answer the code chose for a client,
// such as a ConflictError for a duplicate key, whatever it wraps, so the walk stops there unless pastAppErrors.
function findDatabaseError(error, { pastAppErrors = false } = {}) {
  const seen = new Set();
  while (error && typeof error === "object" && !seen.has(error) && (pastAppErrors || !(error instanceof AppError))) {
    seen.add(error);
    if (isDriverError(error)) {
      return error;
    }
    error = error.cause;
  }
  return null;
}

// A database error's facts that name no value: its codes, and the constraint, table and column it is about.
const DATABASE_FACTS = Object.freeze(["code", "errno", "sqlState", "severity", "routine", "constraint", "table", "column", "schema"]);
// What a log line never keeps of an error's message: email addresses, bearer tokens and long tokens (keys, session
// and reset tokens), as ASVS 6.5.1 asks of a log.
const LOGGED_BEARER = /\bBearer\s+[^\s'"]+/giu;
const LOGGED_EMAIL = /[^\s@'"()<>,;]+@[^\s@'"()<>,;]+\.[^\s@'"()<>,;]+/gu;
const LOGGED_TOKEN = /[A-Za-z0-9+/_=-]{32,}/gu;
const LOGGED_CAUSES = 5;

function scrubLoggedText(text) {
  return String(text).replace(LOGGED_BEARER, "Bearer [removed]").replace(LOGGED_EMAIL, "[removed]").replace(LOGGED_TOKEN, "[removed]");
}

// The stack's code locations, without its first line, which repeats the message.
function stackFrames(error) {
  return String(error.stack || "").split("\n").filter((line) => /^\s+at /u.test(line)).join("\n");
}

/**
 * An error as a log line may hold it: its type, code, message and code locations, and its causes the same way. A
 * database error, and every error wrapping one (json-rest-api's RestApiWriteError copies its message), is logged by
 * its facts and code locations only, never a message: the driver's message, Knex's statement before it and the
 * detail carry the row's values (a duplicate key's email address). That holds below an AppError too, whose own
 * message, which the code chose, is still logged. Any other message has its email addresses, bearer tokens and long
 * tokens replaced with [removed].
 * @param {any} error
 * @returns {Record<string, unknown> | undefined}
 */
export function loggableError(error) {
  const valuesHidden = Boolean(findDatabaseError(error, { pastAppErrors: true }));
  const seen = new Set();
  const describe = (current, depth) => {
    if (!current || typeof current !== "object" || seen.has(current) || depth > LOGGED_CAUSES) {
      return undefined;
    }
    seen.add(current);
    const logged = { type: String(current.name || "Error") };
    if (isDriverError(current)) {
      logged.database = Object.fromEntries(DATABASE_FACTS
        .filter((fact) => current[fact] !== undefined && current[fact] !== null && current[fact] !== "")
        .map((fact) => [fact, current[fact]]));
    } else {
      if (current.code !== undefined) {
        logged.code = current.code;
      }
      if (!valuesHidden || current instanceof AppError) {
        logged.message = scrubLoggedText(current.message ?? "");
      }
    }
    logged.stack = stackFrames(current);
    const cause = describe(current.cause, depth + 1);
    if (cause) {
      logged.cause = cause;
    }
    return logged;
  };
  return describe(error, 0);
}

/**
 * What a client may be told of an error. A database error, thrown as it is or as the cause of a wrapper that copies
 * its message and code (json-rest-api's RestApiWriteError), carries the statement, its values and the driver's codes,
 * which belong in the server log only: it is answered by a stand-in, a 409 ConflictError coded kernel.database.concurrentWrite
 * when the database refused the transaction for a concurrent one, so the request can be sent again, a 409 ConflictError
 * coded kernel.database.duplicateValue for a duplicate key (a unique index or the primary key), else a 500
 * AppError coded internal_server_error, with the wrapper's transactionOutcome. Any other error, and an AppError whatever its cause, comes back
 * unchanged.
 * @param {any} error
 * @returns {any}
 */
export function hideDatabaseError(error) {
  const found = findDatabaseError(error);
  if (!found) {
    return error;
  }
  const code = String(found.code ?? "").toUpperCase();
  const shown = CONCURRENCY_CODES.has(code) || CONCURRENCY_ERRNOS.has(Number(found.errno))
    ? new ConflictError("Another request changed the same data at the same time. Try again.", { code: "kernel.database.concurrentWrite" })
    : DUPLICATE_CODES.has(code) || Number(found.errno) === DUPLICATE_ERRNO
      ? new ConflictError("Another record already holds this value.", { code: "kernel.database.duplicateValue" })
      : new AppError(500, "Internal server error.", { code: "internal_server_error" });
  if (error.transactionOutcome !== undefined) {
    shown.transactionOutcome = error.transactionOutcome;
  }
  return shown;
}

/**
 * The HTTP status an error answers a client with: json-rest-api's refusals, which carry no status, by their code
 * (REST_API_VALIDATION a 422, a REST_API_RESOURCE by its subtype, a missing one a 404, a unique field's clash a 409), any other error by its own
 * status when that is 400 to 599, else 500. The HTTP error handler answers with it, and so does anything else that
 * tells a client of a refusal, such as the assistant's tool results.
 * @param {any} error
 * @returns {number}
 */
export function resolveApiErrorStatus(error) {
  // JSON REST's public error codes need HTTP classification even without status hints.
  switch (String(error?.code || "").trim()) {
    case "REST_API_VALIDATION":
      return 422;
    case "REST_API_RESOURCE":
      switch (error?.subtype) {
        case "not_found": return 404;
        case "forbidden": return 403;
        case "conflict": return 409;
        default: return 400;
      }
    // A stale version, or a unique field's value another record holds (json-rest-api's AnyAPI storage), as
    // json-rest-api's own HTTP transport answers it.
    case "REST_API_VERSION_CONFLICT":
    case "REST_API_UNIQUE_VIOLATION":
      return 409;
    case "REST_API_PRECONDITION_FAILED":
      return 412;
    case "REST_API_FIELDSET_INVALID":
    case "REST_API_INCLUDE_INVALID":
      return 400;
    case "REST_API_PAYLOAD":
      return error?.statusCode === 413 ? 413 : 400;
    case "REST_API_TEMPORAL_DATA_INVALID":
      return 500;
    default: {
      const status = Number(error?.statusCode || error?.status);
      return Number.isInteger(status) && status >= 400 && status <= 599 ? status : 500;
    }
  }
}

export function isDomainError(error) {
  return error instanceof DomainError;
}

// A field error is an English string or { code, params, message }. fieldErrors
// keeps the English strings; fieldErrorCodes carries the coded entries.
export function createValidationError(fieldErrors) {
  const messages = {};
  const fieldErrorCodes = {};
  for (const [field, entry] of Object.entries(fieldErrors || {})) {
    if (!entry || typeof entry !== "object") {
      messages[field] = entry;
      continue;
    }
    messages[field] = String(entry.message || "");
    if (entry.code) {
      fieldErrorCodes[field] = { code: String(entry.code), params: normalizeObjectInput(entry.params) };
    }
  }
  return new AppError(400, "Validation failed.", {
    code: "validation_failed",
    details: {
      fieldErrors: messages,
      ...(Object.keys(fieldErrorCodes).length ? { fieldErrorCodes } : {})
    }
  });
}
