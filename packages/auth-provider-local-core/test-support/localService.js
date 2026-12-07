import os from "node:os";
import { invitationAsGiven } from "@jskit-ai/auth-core/server/authExtensions";
import { noAppProfiles } from "@jskit-ai/auth-core/server/noAppProfiles";
import { createProcessRateLimits } from "@jskit-ai/kernel/server/http";
import { silentLogger } from "@jskit-ai/kernel/server/runtime/logger";
import { resolveLocalAuthConfig } from "../src/server/lib/config.js";
import { createLoggedEmailChangeSender } from "../src/server/lib/emailChange.js";
import { createLoggedConfirmationSender } from "../src/server/lib/emailConfirmation.js";
import { createLoggedRecoverySender } from "../src/server/lib/passwordFlows.js";
import { scryptPasswordStrategy } from "../src/server/lib/passwords.js";
import { createLoggedSecondFactorEvents } from "../src/server/lib/secondFactor.js";
import { createLoggedSignInEvents } from "../src/server/lib/sessions.js";

/**
 * What a test passes to createLocalAuthService besides its backend: a complete
 * configuration resolved from a test environment, and each collaborator's default,
 * with rate-limit counts of its own in this process, as a server without a shared
 * store keeps them.
 * Registration signs in at once, as with AUTH_LOCAL_EMAIL_CONFIRMATION=false,
 * so tests of other flows can register their accounts; the email confirmation
 * tests pass AUTH_LOCAL_EMAIL_CONFIRMATION: "" for the default.
 * @param {object} [options]
 * @param {Record<string, string>} [options.env] Environment values over the test ones.
 * @param {boolean} [options.emailRecovery] True when the test passes its own recoverySender.
 * @param {boolean} [options.emailConfirmationSender] True when the test passes its own confirmationSender.
 * @param {boolean} [options.emailChangeSender] True when the test passes its own emailChangeSender.
 */
function localServiceOptions({ env = {}, emailRecovery = false, emailConfirmationSender = false, emailChangeSender = false } = {}) {
  return {
    config: resolveLocalAuthConfig({
      appRoot: os.tmpdir(),
      env: {
        APP_ENV: "test",
        AUTH_LOCAL_SESSION_SECRET: "test-session-secret",
        APP_PUBLIC_URL: "http://localhost:5173",
        AUTH_LOCAL_RECOVERY_DEV_OUTPUT: "response",
        AUTH_LOCAL_EMAIL_CONFIRMATION: "false",
        ...env
      },
      fileBackend: false,
      emailRecovery,
      emailConfirmationSender,
      emailChangeSender
    }),
    invitationContextResolver: invitationAsGiven,
    logger: silentLogger,
    passwordStrategy: scryptPasswordStrategy,
    profileProjector: noAppProfiles,
    rateLimits: createProcessRateLimits(),
    recoverySender: createLoggedRecoverySender(silentLogger),
    confirmationSender: createLoggedConfirmationSender(silentLogger),
    emailChangeSender: createLoggedEmailChangeSender(silentLogger),
    secondFactorEvents: createLoggedSecondFactorEvents(silentLogger),
    signInEvents: createLoggedSignInEvents(silentLogger)
  };
}

export { localServiceOptions };
