import { createHmac } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { AppError } from "@jskit-ai/kernel/server/runtime/errors";
import { sha256Base64url } from "./tokens.js";

// The file in AUTH_LOCAL_STORE_DIR that holds the code while it is needed.
const SETUP_CODE_FILE = "first-account-setup-code";
// The variable in which a hosting tool may supply the code itself.
const SETUP_CODE_ENV = "AUTH_LOCAL_SETUP_CODE";
// A supplied code needs at least this many letters and digits, as many as a code made here.
const SETUP_CODE_MIN_CHARACTERS = 20;
// Crockford's base32: no I, L, O or U, so a code read aloud or retyped stays exact.
const SETUP_CODE_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const SETUP_CODE_LENGTH = 20;
// What the code is derived for, so it is no other value made with the session secret.
const SETUP_CODE_PURPOSE = "jskit:auth.local:first-account-setup-code";

// The same code on every server that shares AUTH_LOCAL_SESSION_SECRET, which no one can work out without it.
function derivedSetupCode(sessionSecret) {
  const bytes = createHmac("sha256", sessionSecret).update(SETUP_CODE_PURPOSE).digest().subarray(0, SETUP_CODE_LENGTH);
  const characters = Array.from(bytes, (byte) => SETUP_CODE_ALPHABET[byte % 32]);
  return characters.join("").match(/.{5}/gu).join("-");
}

// Letter case, spaces, dashes and other punctuation do not matter.
function normalizedSetupCode(code) {
  return String(code || "").toUpperCase().replace(/[^0-9A-Z]/gu, "");
}

function setupCodeHash(code) {
  return sha256Base64url(normalizedSetupCode(code));
}

function setupCodeRequired() {
  return new AppError(403, "This app has no account yet. Its first account needs the setup code from the server's log or its hosting service.", {
    code: "auth.local.setup.codeRequired"
  });
}

function setupCodeInvalid() {
  return new AppError(403, "That is not this app's setup code. Copy it again from the server's log or its hosting service.", {
    code: "auth.local.setup.codeInvalid"
  });
}

/**
 * The first account of a staging or production server. While local auth has no account,
 * creating one needs a one-time setup code that only the server's operator can
 * read: each start of an ownerless staging or production server derives the code from
 * AUTH_LOCAL_SESSION_SECRET, so every server sharing that secret (and its database) has the same one, writes it in
 * the log and in `first-account-setup-code` in AUTH_LOCAL_STORE_DIR, and keeps only its hash; a new secret makes a
 * new code. A hosting tool that supplies the code in
 * AUTH_LOCAL_SETUP_CODE shows it to the operator itself: the server then uses
 * that code at every start, and neither logs nor writes it. The code admits
 * registrations until an account exists, then stops working and its file is
 * deleted. Development needs no code. In every mode it knows whether the app
 * still has no account, so an invitation-only app can let its first account
 * register; while it knows of none, it checks again when asked, as another server may have created it.
 * @param {object} dependencies
 * @param {import("../types.js").AuthLocalBackend} dependencies.backend
 * @param {import("../types.js").AuthLocalConfig} dependencies.config
 * @param {import("@jskit-ai/kernel/server/types").RuntimeLogger} dependencies.logger
 */
function createFirstAccountSetup({ backend, config, logger }) {
  const codeFile = path.join(config.storeDir, SETUP_CODE_FILE);
  let codeHash = null;
  let ownerless = false;
  let started = null;
  // The check for an account another server created, one at a time: a private guard, not shared state.
  let checking = null;

  // The file only hands the code to the operator, and the log has it too, so
  // a store directory that cannot be written does not stop the server.
  function writeCodeFile(code) {
    try {
      fs.mkdirSync(config.storeDir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(codeFile, `${code}\n`, { mode: 0o600 });
      fs.chmodSync(codeFile, 0o600);
      return codeFile;
    } catch (error) {
      logger.warn({ error: error.message, firstAccountSetupCodeFile: codeFile }, "Local auth could not write its setup code file.");
      return "";
    }
  }

  function removeCodeFile() {
    try {
      fs.rmSync(codeFile, { force: true });
    } catch (error) {
      logger.warn({ error: error.message, firstAccountSetupCodeFile: codeFile }, "Local auth could not delete its setup code file.");
    }
  }

  function finish() {
    codeHash = null;
    ownerless = false;
    removeCodeFile();
  }

  async function prepare() {
    if (await backend.withTransaction((tx) => tx.users.hasAny())) {
      finish();
      return;
    }
    ownerless = true;
    if (!config.isStagingOrProduction) {
      return;
    }
    if (config.setupCode) {
      // The hosting tool shows its code, so a file left by an earlier start would only mislead.
      codeHash = setupCodeHash(config.setupCode);
      removeCodeFile();
      logger.warn(
        { firstAccountSetupCodeEnv: SETUP_CODE_ENV },
        `Local auth has no account yet: register the first account with the setup code in ${SETUP_CODE_ENV}.`
      );
      return;
    }
    const code = derivedSetupCode(config.sessionSecret);
    codeHash = setupCodeHash(code);
    logger.warn(
      { firstAccountSetupCode: code, firstAccountSetupCodeFile: writeCodeFile(code) },
      "Local auth has no account yet: register the first account with this setup code."
    );
  }

  /**
   * Checks for an account once, when the server starts; in development and test,
   * only whether there is one. Later calls answer the same check.
   */
  function start() {
    started ??= prepare().catch((error) => {
      started = null;
      throw error;
    });
    return started;
  }

  // True when the code (by its hash, "" for none) admits the app's first account; false when an account exists and no
  // code is needed.
  async function admitIn(tx, enteredHash) {
    if (await tx.users.hasAny()) {
      finish();
      return false;
    }
    if (!enteredHash) {
      throw setupCodeRequired();
    }
    if (enteredHash !== codeHash) {
      throw setupCodeInvalid();
    }
    return true;
  }

  /**
   * The hash a pending provider sign-in keeps of the setup code it started with, "" for none: the code itself is
   * never stored.
   * @param {unknown} setupCode
   */
  function hashOf(setupCode) {
    return String(setupCode || "").trim() ? setupCodeHash(setupCode) : "";
  }

  /**
   * Refuses a registration while the first account needs its setup code and
   * `setupCode` is not it. Answers true when the setup code admitted it: the
   * app's first account, which only the server's operator can register, so it
   * needs no email confirmation.
   * @param {unknown} setupCode
   * @returns {Promise<boolean>}
   */
  async function admitRegistration(setupCode) {
    await start();
    return codeHash !== null && (await backend.withTransaction((tx) => admitIn(tx, hashOf(setupCode))));
  }

  /**
   * Refuses, in the transaction that would create it, an account made by a
   * provider sign-in while the first account needs its setup code, unless the
   * sign-in started with it (`setupCodeHash`, hashOf's). Answers true when the
   * setup code admitted it as the app's first account, which the transaction
   * then creates with `users.createFirst`. Call `start()` before the transaction.
   * @param {import("../types.js").AuthLocalBackendTransaction} tx
   * @param {string} [setupCodeHash] The hash the pending sign-in kept, "" for none.
   * @returns {Promise<boolean>}
   */
  async function admitOAuthAccount(tx, setupCodeHash = "") {
    return codeHash !== null && admitIn(tx, setupCodeHash);
  }

  /** Called once this server has created an account: the code stops working. */
  function accountCreated() {
    if (codeHash !== null) {
      finish();
    }
    ownerless = false;
  }

  /**
   * While this server knows of no account, checks the backend, which every server shares, for one another server
   * created, without waiting: once there is one, the setup ends here too. Answers nothing; isOwnerless() and
   * isWaiting() answer from the latest check.
   */
  function checkForAccount() {
    if (!ownerless || checking) return;
    checking = backend.withRecords((records) => records.users.hasAny())
      .then((hasAny) => {
        if (hasAny) finish();
      })
      .catch((error) => {
        logger.warn({ error: error.message }, "Local auth could not check whether another server created the first account.");
      })
      .finally(() => {
        checking = null;
      });
  }

  /** True while the app has no account, as far as this server knows. */
  function isOwnerless() {
    return ownerless;
  }

  /** True while the first account needs the setup code, as far as this server knows. */
  function isWaiting() {
    return codeHash !== null;
  }

  return Object.freeze({
    start,
    admitRegistration,
    admitOAuthAccount,
    hashOf,
    accountCreated,
    checkForAccount,
    isOwnerless,
    isWaiting
  });
}

export { SETUP_CODE_ENV, SETUP_CODE_FILE, SETUP_CODE_MIN_CHARACTERS, createFirstAccountSetup, normalizedSetupCode };
