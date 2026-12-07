import { AppError } from "@jskit-ai/kernel/server/runtime/errors";
import { parsePositiveInteger } from "@jskit-ai/kernel/server/runtime";

/**
 * The failed sign-ins in a row after which an account must wait before its next
 * attempt, the first wait, and the longest: each further failure doubles the
 * wait, up to the longest. NIST SP 800-63B gives 30 seconds up to an hour as
 * its example.
 */
const DEFAULT_SIGN_IN_THROTTLE = Object.freeze({
  failuresBeforeWait: 5,
  firstWaitSeconds: 30,
  maxWaitSeconds: 3600
});

/** NIST SP 800-63B: at most 100 consecutive failed attempts on one account. */
const MAX_FAILURES_BEFORE_WAIT = 100;

/**
 * The sign-in attempts one email address may make in a window, right passwords included, on every server sharing
 * the rate-limit counts. Above a person's mistypes and the five failures before the first wait, so the failure wait
 * stays the first answer to guessing; it caps what the failure wait does not count, such as attempts sent at once.
 */
const DEFAULT_SIGN_IN_ATTEMPTS = Object.freeze({
  limit: 10,
  windowSeconds: 15 * 60
});

/** The longest window of sign-in attempts: a day. */
const MAX_ATTEMPTS_WINDOW_SECONDS = 24 * 60 * 60;

/** An account's failures are forgotten a day after its last one. */
const FORGET_FAILURES_AFTER_MS = 24 * 60 * 60 * 1000;

function readSetting(env, name, fallback) {
  const raw = env[name];
  if (raw === undefined || String(raw).trim() === "") {
    return fallback;
  }
  const value = parsePositiveInteger(raw);
  if (value === null) {
    throw new Error(`${name} must be a positive whole number.`);
  }
  return value;
}

/**
 * How failed sign-ins slow down one account, from AUTH_LOCAL_SIGN_IN_FAILURES_BEFORE_WAIT,
 * AUTH_LOCAL_SIGN_IN_FIRST_WAIT_SECONDS and AUTH_LOCAL_SIGN_IN_MAX_WAIT_SECONDS.
 * @param {import("@jskit-ai/kernel/server/types").RuntimeEnv} env
 */
function resolveSignInThrottle(env) {
  const failuresBeforeWait = readSetting(
    env,
    "AUTH_LOCAL_SIGN_IN_FAILURES_BEFORE_WAIT",
    DEFAULT_SIGN_IN_THROTTLE.failuresBeforeWait
  );
  const firstWaitSeconds = readSetting(
    env,
    "AUTH_LOCAL_SIGN_IN_FIRST_WAIT_SECONDS",
    DEFAULT_SIGN_IN_THROTTLE.firstWaitSeconds
  );
  const maxWaitSeconds = readSetting(env, "AUTH_LOCAL_SIGN_IN_MAX_WAIT_SECONDS", DEFAULT_SIGN_IN_THROTTLE.maxWaitSeconds);
  if (failuresBeforeWait > MAX_FAILURES_BEFORE_WAIT) {
    throw new Error(`AUTH_LOCAL_SIGN_IN_FAILURES_BEFORE_WAIT must be at most ${MAX_FAILURES_BEFORE_WAIT}.`);
  }
  if (maxWaitSeconds < firstWaitSeconds) {
    throw new Error("AUTH_LOCAL_SIGN_IN_MAX_WAIT_SECONDS must be at least AUTH_LOCAL_SIGN_IN_FIRST_WAIT_SECONDS.");
  }
  return Object.freeze({
    failuresBeforeWait,
    firstWaitMs: firstWaitSeconds * 1000,
    maxWaitMs: maxWaitSeconds * 1000
  });
}

/**
 * How many sign-in attempts one email address may make in a window, from AUTH_LOCAL_SIGN_IN_ATTEMPTS_PER_ACCOUNT and
 * AUTH_LOCAL_SIGN_IN_ATTEMPTS_WINDOW_SECONDS.
 * @param {import("@jskit-ai/kernel/server/types").RuntimeEnv} env
 */
function resolveSignInAttempts(env) {
  const limit = readSetting(env, "AUTH_LOCAL_SIGN_IN_ATTEMPTS_PER_ACCOUNT", DEFAULT_SIGN_IN_ATTEMPTS.limit);
  const windowSeconds = readSetting(env, "AUTH_LOCAL_SIGN_IN_ATTEMPTS_WINDOW_SECONDS", DEFAULT_SIGN_IN_ATTEMPTS.windowSeconds);
  if (windowSeconds > MAX_ATTEMPTS_WINDOW_SECONDS) {
    throw new Error(`AUTH_LOCAL_SIGN_IN_ATTEMPTS_WINDOW_SECONDS must be at most ${MAX_ATTEMPTS_WINDOW_SECONDS}.`);
  }
  return Object.freeze({
    limit,
    windowMs: windowSeconds * 1000
  });
}

/**
 * The milliseconds the account must still wait before its next sign-in, or 0.
 * @param {{ lockedUntil: string } | null} record
 * @param {number} now
 */
function signInWaitMs(record, now) {
  const lockedUntil = Date.parse(record?.lockedUntil || "");
  return Number.isFinite(lockedUntil) && lockedUntil > now ? lockedUntil - now : 0;
}

/**
 * A record's failures after one more: how many in a row (those older than a day
 * are forgotten), the last one, and until when the next attempt must wait. The
 * sign-in throttle counts an account email's failed sign-ins this way, and the
 * second factor an account's wrong codes.
 * @param {ReturnType<typeof resolveSignInThrottle>} throttle
 * @param {{ failures: number, lastFailedAt: string } | null} record
 * @param {number} now
 */
function nextFailures(throttle, record, now) {
  const lastFailedAt = Date.parse(record?.lastFailedAt || "");
  const recent = Number.isFinite(lastFailedAt) && now - lastFailedAt < FORGET_FAILURES_AFTER_MS;
  const failures = (recent ? record.failures : 0) + 1;
  const waits = failures - throttle.failuresBeforeWait + 1;
  const waitMs = waits > 0 ? Math.min(throttle.maxWaitMs, throttle.firstWaitMs * 2 ** (waits - 1)) : 0;
  return {
    failures,
    lastFailedAt: new Date(now).toISOString(),
    lockedUntil: waitMs > 0 ? new Date(now + waitMs).toISOString() : ""
  };
}

/**
 * The account's record after one more failed sign-in.
 * @param {ReturnType<typeof resolveSignInThrottle>} throttle
 * @param {{ failures: number, lastFailedAt: string } | null} record
 * @param {string} email
 * @param {number} now
 */
function recordSignInFailure(throttle, record, email, now) {
  return { email, ...nextFailures(throttle, record, now) };
}

/** Failure records whose last failure is old enough to forget. */
function forgottenFailuresBefore(now) {
  return new Date(now - FORGET_FAILURES_AFTER_MS).toISOString();
}

/**
 * A wait's refusal params: the minutes to wait, rounded up, and the exact
 * seconds, which Retry-After also gives.
 * @param {number} waitMs
 */
function waitParams(waitMs) {
  const retryAfterSeconds = Math.max(1, Math.ceil(waitMs / 1000));
  return { count: Math.ceil(retryAfterSeconds / 60), retryAfterSeconds };
}

/**
 * The refusal of a password sign-in while its email address waits, with the minutes to wait; Retry-After gives the
 * exact seconds. It names the email address, never an account: an address with no account waits the same, so the
 * refusal does not tell whether one exists. The sign-in page adds the other ways forward it offers.
 * @param {number} waitMs
 */
function signInLockedError(waitMs) {
  const params = waitParams(waitMs);
  const unit = params.count === 1 ? "minute" : "minutes";
  const message = `Password sign-in for this email address is paused for ${params.count} ${unit} after too many failed attempts. Try again after that.`;
  return new AppError(429, message, {
    code: "auth.local.login.locked",
    params,
    headers: { "retry-after": String(params.retryAfterSeconds) }
  });
}

/**
 * The refusal of a password sign-in while its email address has made all its attempts of the window
 * (resolveSignInAttempts), with the minutes to wait; Retry-After gives the exact seconds. It keeps the code of the
 * failure wait, `auth.local.login.locked`, which the sign-in page branches on to show the other ways forward, with a
 * sentence of its own (`messageCode`). Like that one, it names the email address, never an account.
 * @param {number} waitMs
 */
function signInAttemptsError(waitMs) {
  const params = waitParams(waitMs);
  const unit = params.count === 1 ? "minute" : "minutes";
  const message = `Password sign-in for this email address is paused for ${params.count} ${unit} after too many attempts. Try again after that.`;
  return new AppError(429, message, {
    code: "auth.local.login.locked",
    params,
    messageCode: "auth.local.login.rateLimited",
    messageParams: params,
    headers: { "retry-after": String(params.retryAfterSeconds) }
  });
}

export {
  DEFAULT_SIGN_IN_THROTTLE,
  forgottenFailuresBefore,
  nextFailures,
  recordSignInFailure,
  resolveSignInAttempts,
  resolveSignInThrottle,
  signInAttemptsError,
  signInLockedError,
  signInWaitMs,
  waitParams
};
