import { createHmac, randomInt, timingSafeEqual } from "node:crypto";
import { nowSeconds, randomToken, sha256Base64url } from "./tokens.js";

// What each keyed reference proves, so a link's MAC never passes as a handle's.
const LINK_PURPOSE = "jskit.auth.local.confirmation-link";
const PENDING_REGISTRATION_PURPOSE = "jskit.auth.local.pending-registration";
const CODE_DIGITS = 6;


function referenceMac(secret, purpose, parts) {
  return createHmac("sha256", String(secret || ""))
    .update([purpose, ...parts].join("\n"))
    .digest("base64url");
}

/**
 * True when two texts are equal, compared in constant time for texts of one length, as hashes are.
 * @param {string} left
 * @param {string} right
 */
function sameSecret(left, right) {
  const leftBuffer = Buffer.from(String(left || ""));
  const rightBuffer = Buffer.from(String(right || ""));
  return leftBuffer.length > 0 && leftBuffer.length === rightBuffer.length && timingSafeEqual(leftBuffer, rightBuffer);
}

/** The issue time of a reference, from its base-36 seconds; 0 when that is not one. */
function readIssuedAtMs(text) {
  const seconds = Number.parseInt(String(text || ""), 36);
  return Number.isSafeInteger(seconds) && seconds > 0 ? seconds * 1000 : 0;
}

/**
 * A new confirmation link's code: random, with the email it confirms and when it was issued, under the server's
 * key. The email inside is what the link's holder already has: the link was emailed to it. Only its hash is stored.
 * @param {string} email
 * @param {string} secret
 */
function newConfirmationLinkToken(email, secret) {
  const nonce = randomToken(32);
  const issuedAt = nowSeconds().toString(36);
  const encodedEmail = Buffer.from(email, "utf8").toString("base64url");
  return `${nonce}.${issuedAt}.${encodedEmail}.${referenceMac(secret, LINK_PURPOSE, [nonce, issuedAt, email])}`;
}

/**
 * The email a confirmation link's code was issued for, and when, once its key checks; null for any other text,
 * such as a code from before links named their email.
 * @param {string} token
 * @param {string} secret
 * @returns {{ email: string, issuedAtMs: number } | null}
 */
function readConfirmationLinkToken(token, secret) {
  const parts = String(token || "").split(".");
  if (parts.length !== 4) {
    return null;
  }
  const [nonce, issuedAt, encodedEmail, mac] = parts;
  const email = Buffer.from(encodedEmail, "base64url").toString("utf8");
  const issuedAtMs = readIssuedAtMs(issuedAt);
  if (!email || !issuedAtMs || !sameSecret(mac, referenceMac(secret, LINK_PURPOSE, [nonce, issuedAt, email]))) {
    return null;
  }
  return { email, issuedAtMs };
}

/**
 * A new pending-registration handle, given only to the browser that registered: random, with when it was issued,
 * under the server's key for the email, which it does not contain. Only its hash is stored.
 * @param {string} email
 * @param {string} secret
 */
function newPendingRegistration(email, secret) {
  const nonce = randomToken(24);
  const issuedAt = nowSeconds().toString(36);
  return `${nonce}.${issuedAt}.${referenceMac(secret, PENDING_REGISTRATION_PURPOSE, [nonce, issuedAt, email])}`;
}

/**
 * When a pending-registration handle was issued for this email, once its key checks; 0 for any other text.
 * @param {string} handle
 * @param {string} email
 * @param {string} secret
 */
function readPendingRegistration(handle, email, secret) {
  const parts = String(handle || "").split(".");
  if (parts.length !== 3) {
    return 0;
  }
  const [nonce, issuedAt, mac] = parts;
  const issuedAtMs = readIssuedAtMs(issuedAt);
  return issuedAtMs && sameSecret(mac, referenceMac(secret, PENDING_REGISTRATION_PURPOSE, [nonce, issuedAt, email])) ? issuedAtMs : 0;
}

/** A new 6-digit confirmation code, from the system's random source, leading zeros kept. */
function newConfirmationCode() {
  return String(randomInt(0, 10 ** CODE_DIGITS)).padStart(CODE_DIGITS, "0");
}

/**
 * The 6 digits of a typed confirmation code, its spaces removed (an application may show "482 913"); "" when it is
 * not 6 digits.
 * @param {unknown} code
 */
function typedConfirmationCode(code) {
  const digits = String(code ?? "").replace(/\s+/gu, "");
  return new RegExp(`^\\d{${CODE_DIGITS}}$`, "u").test(digits) ? digits : "";
}

/**
 * The stored hash of a registration's confirmation code, as a link's code is stored, with the email it was sent to,
 * so one code sent to two emails is two hashes.
 * @param {string} email
 * @param {string} code
 */
function confirmationCodeHash(email, code) {
  return sha256Base64url(`${email}\n${code}`);
}

export {
  confirmationCodeHash,
  newConfirmationCode,
  newConfirmationLinkToken,
  newPendingRegistration,
  readConfirmationLinkToken,
  readPendingRegistration,
  sameSecret,
  typedConfirmationCode
};
