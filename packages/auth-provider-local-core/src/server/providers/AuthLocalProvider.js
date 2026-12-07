import {
  attachDeferredAuthService,
  createDeferredAuthService
} from "@jskit-ai/auth-core/server/deferredAuthService";
import { noAppProfiles } from "@jskit-ai/auth-core/server/noAppProfiles";
import { createProcessRateLimits } from "@jskit-ai/kernel/server/http";
import { defineProvider } from "@jskit-ai/kernel/shared/capabilities";
import { deliverMessage } from "@jskit-ai/kernel/server/runtime/appEnvironment";
import { appEnvironment } from "@jskit-ai/kernel/shared/support/appEnvironment";
import { resolveLocalAuthConfig } from "../lib/config.js";
import { DELIVERY_SHUTDOWN_WAIT_MS, createLocalDeliveries } from "../lib/deliveries.js";
import {
  confirmEveryRegistrationByLink,
  createLoggedConfirmationSender
} from "../lib/emailConfirmation.js";
import { createLoggedEmailChangeSender } from "../lib/emailChange.js";
import { createLocalFileBackend } from "../lib/fileBackend.js";
import { createFirstAccountSetup } from "../lib/firstAccountSetup.js";
import { noPassIdentities } from "../lib/passSignIn.js";
import { createLoggedRecoverySender } from "../lib/passwordFlows.js";
import { scryptPasswordStrategy } from "../lib/passwords.js";
import { createLoggedSecondFactorEvents } from "../lib/secondFactor.js";
import { createLocalAuthService } from "../lib/service.js";
import { createLoggedSignInEvents } from "../lib/sessions.js";

// The emails each started auth service is still sending, by the service its setup gave out, for its shutdown.
const deliveriesByService = new WeakMap();

// What each method local auth calls on an installed auth.local.backend must do, for the refusal that names one missing.
const BACKEND_METHODS = Object.freeze({
  withTransaction: "withTransaction(callback) runs the callback in one transaction on the backend's records and " +
    "answers what it answered.",
  withRecords: "withRecords(callback) runs the callback on the same records outside a transaction, each call on its " +
    "own, and answers what it answered: local auth reads each signed-in request's session and user through it since " +
    "@jskit-ai/auth-provider-local-core 0.2.47 (JSKIT 0.2.111). A backend with no cheaper reads can give its " +
    "withTransaction, as the file backend does."
});

// What each record method local auth calls on an installed auth.local.backend's records must do, for the refusal that
// names one missing.
const RECORD_METHODS = Object.freeze({
  "users.createFirst": "users.createFirst(input) creates the account only while no account exists, and answers it, " +
    "or null when one does: of two calls at once, on one server or two, exactly one creates (since " +
    "@jskit-ai/auth-provider-local-core 0.2.74, JSKIT 0.2.184)."
});

/**
 * Refuses, as the server starts, an installed auth.local.backend whose records have no method local auth calls, which
 * would otherwise fail at the first request that calls it. Reading the records runs no statement.
 * @param {import("../types.js").AuthLocalBackend} backend
 */
async function requireRecordMethods(backend) {
  const missing = await backend.withRecords((records) => Object.keys(RECORD_METHODS).filter((path) => {
    const [group, name] = path.split(".");
    // readable-check: allow method-probe - input validation: an application supplies its own auth.local.backend
    return typeof records?.[group]?.[name] !== "function";
  }));
  if (missing.length === 0) return;
  throw new Error([
    `The installed auth.local.backend's records have no ${missing.join(" and no ")}.`,
    ...missing.map((path) => RECORD_METHODS[path]),
    `Add ${missing.length === 1 ? "it" : "them"} to the provider of auth.local.backend ` +
      "(@jskit-ai/auth-provider-local-core's CHANGELOG says how)."
  ].join(" "));
}

/**
 * Refuses, as the server starts, an installed auth.local.backend without a method local auth calls, which would
 * otherwise fail at the first request that calls it: each signed-in request, for withRecords.
 * @param {import("../types.js").AuthLocalBackend} backend
 */
function requireBackendMethods(backend) {
  // readable-check: allow method-probe - input validation: an application supplies its own auth.local.backend
  const missing =Object.keys(BACKEND_METHODS).filter((name) => typeof backend[name] !== "function");
  if (missing.length === 0) return;
  throw new Error([
    `The installed auth.local.backend has no ${missing.join(" and no ")}.`,
    ...missing.map((name) => BACKEND_METHODS[name]),
    `Add ${missing.length === 1 ? "it" : "them"} to the provider of auth.local.backend ` +
      "(@jskit-ai/auth-provider-local-core's CHANGELOG says how)."
  ].join(" "));
}

/**
 * An installed email sender, sending as APP_ENV says (`deliverMessage`): production sends each email to its address;
 * staging only to STAGING_EMAIL_TO, passing the address it was for as `originalEmail`, or logs it when that is unset;
 * development and test log it, link included, which the person testing follows.
 * @template {{ email: string }} D
 * @param {object} dependencies
 * @param {import("@jskit-ai/kernel/server/types").RuntimeEnv} dependencies.env
 * @param {import("@jskit-ai/kernel/server/types").RuntimeLogger} dependencies.logger
 * @param {(delivery: D & { originalEmail: string }) => Promise<void>} dependencies.sender
 * @param {string} dependencies.name What the email is, such as "password reset".
 * @returns {(delivery: D) => Promise<void>}
 */
function sendAsAppEnvironmentSays({ env, logger, sender, name }) {
  return async (delivery) => {
    const { email, ...link } = delivery;
    await deliverMessage({
      env,
      logger,
      channel: "email",
      to: email,
      summary: `the ${name} email to ${email}`,
      details: link,
      send: (to, { originalTo }) => sender({ ...delivery, email: to, originalEmail: originalTo })
    });
  };
}

/**
 * The `auth.local.identity-keys` an app's tests install in place of Apple's and Google's published keys, checked: only
 * `apple` and `google` key sets, and only where APP_ENV is development or test, since whoever holds the stand-in's
 * private key could sign in as anyone.
 * @param {import("../types.js").AuthLocalIdentityKeys | null} identityKeys
 * @param {import("@jskit-ai/kernel/server/types").RuntimeEnv} env
 */
function checkedIdentityKeys(identityKeys, env) {
  if (identityKeys === null) return undefined;
  const environment = appEnvironment(env);
  if (environment !== "development" && environment !== "test") {
    throw new Error(`auth.local.identity-keys replaces Apple's and Google's published keys, for tests only, and APP_ENV is ${environment}. Install it only in development and test.`);
  }
  const entries = identityKeys && typeof identityKeys === "object" ? Object.entries(identityKeys) : null;
  if (!entries || entries.some(([provider, keySet]) => !["apple", "google"].includes(provider) || typeof keySet !== "function")) {
    throw new TypeError("auth.local.identity-keys must be { apple, google }, each a key set as jose's createLocalJWKSet makes one.");
  }
  return Object.freeze(Object.fromEntries(entries));
}

const AuthLocalProvider = defineProvider({
  id: "auth.local",
  requires: {
    appRoot: "runtime.app-root",
    env: "runtime.env",
    extensions: "auth.extensions",
    logger: "runtime.logger"
  },
  optional: {
    backend: "auth.local.backend",
    confirmationMode: "auth.local.confirmation-mode",
    confirmationSender: "auth.local.confirmation-sender",
    emailChangeSender: "auth.local.email-change-sender",
    identityKeys: "auth.local.identity-keys",
    passIdentity: "auth.local.pass-identity",
    passwordStrategy: "auth.local.password-strategy",
    profileProjector: "auth.profile.projector",
    rateLimits: "runtime.http.rate-limits",
    recoverySender: "auth.local.recovery-sender",
    secondFactorEvents: "auth.local.second-factor-events",
    signInEvents: "auth.local.sign-in-events"
  },
  provides: {
    authService: "auth.service"
  },
  setup() {
    return { authService: createDeferredAuthService() };
  },
  /**
   * @param {object} dependencies
   * @param {import("@jskit-ai/kernel/server/types").RuntimeAppRoot} dependencies.appRoot
   * @param {import("../types.js").AuthLocalBackend | null} dependencies.backend The `auth.local.backend`, when one is installed.
   * @param {import("../types.js").AuthLocalConfirmationMode | null} dependencies.confirmationMode The
   *   `auth.local.confirmation-mode`, when one is installed.
   * @param {import("../types.js").AuthLocalConfirmationSender | null} dependencies.confirmationSender The
   *   `auth.local.confirmation-sender`, when one is installed.
   * @param {import("../types.js").AuthLocalEmailChangeSender | null} dependencies.emailChangeSender The
   *   `auth.local.email-change-sender`, when one is installed.
   * @param {import("@jskit-ai/kernel/server/types").RuntimeEnv} dependencies.env
   * @param {import("@jskit-ai/auth-core/server/types").AuthExtensions} dependencies.extensions
   * @param {import("../types.js").AuthLocalIdentityKeys | null} dependencies.identityKeys The
   *   `auth.local.identity-keys`, a test's stand-in for Apple's and Google's published keys, when one is installed.
   * @param {import("@jskit-ai/kernel/server/types").RuntimeLogger} dependencies.logger
   * @param {import("../types.js").AuthLocalPassIdentity | null} dependencies.passIdentity The `auth.local.pass-identity`,
   *   when one is installed: required while AUTH_PASS_PUBLIC_KEY turns on pass sign-in.
   * @param {import("../types.js").AuthLocalPasswordStrategy | null} dependencies.passwordStrategy The `auth.local.password-strategy`, when one is installed.
   * @param {import("@jskit-ai/auth-core/server/types").AuthProfileProjector | null} dependencies.profileProjector The `auth.profile.projector`, when one is installed.
   * @param {import("@jskit-ai/kernel/server/types").RuntimeHttpRateLimits | null} dependencies.rateLimits The
   *   `runtime.http.rate-limits` every server of the application shares (`@jskit-ai/database-runtime`'s), when one is
   *   installed: each email address's sign-in attempts count there, or else in this process alone.
   * @param {import("../types.js").AuthLocalRecoverySender | null} dependencies.recoverySender The `auth.local.recovery-sender`, when one is installed.
   * @param {import("../types.js").AuthLocalSecondFactorEvents | null} dependencies.secondFactorEvents The
   *   `auth.local.second-factor-events`, when one is installed.
   * @param {import("../types.js").AuthLocalSignInEvents | null} dependencies.signInEvents The
   *   `auth.local.sign-in-events`, when one is installed.
   */
  async boot(
    {
      appRoot,
      backend,
      confirmationMode,
      confirmationSender,
      emailChangeSender,
      env,
      extensions,
      identityKeys,
      logger,
      passIdentity,
      passwordStrategy,
      profileProjector,
      rateLimits,
      recoverySender,
      secondFactorEvents,
      signInEvents
    },
    { outputs }
  ) {
    const identityKeySets = checkedIdentityKeys(identityKeys, env);
    const fileBackend = backend === null;
    if (!fileBackend) {
      requireBackendMethods(backend);
      await requireRecordMethods(backend);
    }
    const emailRecovery = recoverySender !== null;
    const emailConfirmationSender = confirmationSender !== null;
    const emailedChange = emailChangeSender !== null;
    const config = resolveLocalAuthConfig({
      appRoot,
      env,
      fileBackend,
      emailRecovery,
      emailConfirmationSender,
      emailChangeSender: emailedChange
    });
    if (config.passSignIn && passIdentity === null) {
      throw new Error("AUTH_PASS_PUBLIC_KEY turns on one-time pass sign-in, and no auth.local.pass-identity is installed to name the account each pass signs in. Install one, or unset AUTH_PASS_PUBLIC_KEY.");
    }
    const localBackend = fileBackend ? createLocalFileBackend({ storeDir: config.storeDir }) : backend;
    // A staging or production server without accounts logs its setup code as it starts.
    const firstAccountSetup = createFirstAccountSetup({ backend: localBackend, config, logger });
    await firstAccountSetup.start();
    // An installed sender sends as APP_ENV says: only production emails each address; staging emails only
    // STAGING_EMAIL_TO; development and test log each email. The confirmation mode sends nothing, so it applies
    // everywhere.
    const deliveries = createLocalDeliveries({ logger });
    deliveriesByService.set(outputs.authService, deliveries);
    const baseService = createLocalAuthService({
      backend: localBackend,
      config,
      confirmationMode: confirmationMode ?? confirmEveryRegistrationByLink,
      confirmationSender: emailConfirmationSender
        ? sendAsAppEnvironmentSays({ env, logger, sender: confirmationSender, name: "email confirmation" })
        : createLoggedConfirmationSender(logger),
      deliveries,
      emailChangeSender: emailedChange
        ? sendAsAppEnvironmentSays({ env, logger, sender: emailChangeSender, name: "email change" })
        : createLoggedEmailChangeSender(logger),
      firstAccountSetup,
      identityKeySets,
      invitationContextResolver: extensions.resolveInvitationContextResolver(),
      logger,
      passIdentity: passIdentity ?? noPassIdentities,
      passwordStrategy: passwordStrategy ?? scryptPasswordStrategy,
      profileProjector: profileProjector ?? noAppProfiles,
      rateLimits: rateLimits ?? createProcessRateLimits(),
      recoverySender: emailRecovery
        ? sendAsAppEnvironmentSays({ env, logger, sender: recoverySender, name: "password reset" })
        : createLoggedRecoverySender(logger),
      secondFactorEvents: secondFactorEvents ?? createLoggedSecondFactorEvents(logger),
      signInEvents: signInEvents ?? createLoggedSignInEvents(logger)
    });
    // readable-check: allow setter-seam - deferred until boot: auth.service is built after every setup has registered its auth extensions, and those setups already receive it
    attachDeferredAuthService(outputs.authService, extensions.decorateService(baseService));
  },
  /**
   * Waits for the emails local auth is still sending, and the sign-in events it is handing over, for a while: a reset
   * or confirmation link asked for just before the server stops still arrives. It stops before the providers it depends on, such as the sender's. A
   * boot that stopped before making its service sent nothing.
   */
  async shutdown(_dependencies, { outputs }) {
    const deliveries = deliveriesByService.get(outputs.authService);
    if (deliveries) {
      await deliveries.settled({ timeoutMs: DELIVERY_SHUTDOWN_WAIT_MS });
    }
  }
});

export { AuthLocalProvider };
