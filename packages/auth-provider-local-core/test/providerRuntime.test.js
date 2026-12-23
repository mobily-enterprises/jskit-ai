import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { ActionProvider } from "@jskit-ai/kernel/server/actions";
import { EventProvider } from "@jskit-ai/kernel/server/runtime";
import { createCapabilityRuntime, defineProvider } from "@jskit-ai/kernel/shared/capabilities";
import { createAuthExtensions } from "@jskit-ai/auth-core/server/authExtensions";
import { silentLogger } from "@jskit-ai/kernel/server/runtime/logger";
import { DEV_AUTH_SECRET_HEADER } from "@jskit-ai/auth-core/server/devAuth";
import { AuthFeature } from "@jskit-ai/auth-core/server/providers/AuthFeature";
import { AuthLocalProvider } from "../src/server/providers/AuthLocalProvider.js";
import { localServiceOptions } from "../test-support/localService.js";
import {
  createLocalAuthRegisterHookDecorator,
  createLocalAuthService,
  createLocalFileBackend,
  hashPassword,
  normalizePasswordStrategy,
  resolveLocalAuthConfig,
  verifyPassword
} from "../src/server/lib/index.js";

const DEV_AUTH_SECRET = "local-preview-exchange-secret";
// A production server's settings: its secrets and no development output. Only production sends an installed sender's
// email to its address.
const PRODUCTION = Object.freeze({
  APP_ENV: "production",
  NODE_ENV: "production",
  AUTH_LOCAL_SESSION_SECRET: "fixture-session-secret",
  AUTH_LOCAL_FILE_STAGING_OR_PRODUCTION_ACK: "true",
  AUTH_LOCAL_RECOVERY_DEV_OUTPUT: ""
});
const STAGING = Object.freeze({ ...PRODUCTION, APP_ENV: "staging" });
const temporaryStoreDirs = [];
// Every runtime a test started. Local auth sends emails and sign-in events after answering, and each one's store
// transaction creates store.lock in the store directory, so a directory is removed only once its app has stopped,
// which waits for them.
const startedRuntimes = [];

async function temporaryStoreDir(prefix) {
  const storeDir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  temporaryStoreDirs.push(storeDir);
  return storeDir;
}

/** Stops a started app, then removes its store directory. */
async function removeStartedApp(app) {
  await app.runtime.shutdown();
  await fs.rm(app.storeDir, { recursive: true, force: true });
}

test.after(async () => {
  for (const runtime of startedRuntimes) await runtime.shutdown();
  await Promise.all(temporaryStoreDirs.map((storeDir) => fs.rm(storeDir, { recursive: true, force: true })));
});

// The setup code a production server without accounts asks its first registration for.
async function firstAccountSetupCode(storeDir) {
  return (await fs.readFile(path.join(storeDir, "first-account-setup-code"), "utf8")).trim();
}

// Waits, a turn of the event loop at a time, until done() holds: for what local auth does after it has answered, such
// as sending a password reset email.
async function eventually(done) {
  while (!done()) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

function createReplyFixture() {
  const cookies = {};
  const cookieOptions = {};
  return {
    cookies,
    cookieOptions,
    setCookie(name, value, options) {
      cookies[name] = value;
      cookieOptions[name] = options;
    },
    clearCookie(name) {
      delete cookies[name];
      delete cookieOptions[name];
    }
  };
}

function createLocalAuthRequest({
  cookies = {},
  headers = {},
  host = "localhost:4100",
  remoteAddress = "127.0.0.1"
} = {}) {
  return {
    cookies,
    headers: {
      host,
      ...headers
    },
    socket: {
      remoteAddress
    }
  };
}

function createDevAuthExchangeRequest(options = {}) {
  const request = createLocalAuthRequest(options);
  return {
    ...request,
    headers: {
      ...request.headers,
      [DEV_AUTH_SECRET_HEADER]: DEV_AUTH_SECRET
    }
  };
}

function devAuthEnv() {
  return {
    AUTH_DEV_BYPASS_ENABLED: "true",
    AUTH_DEV_BYPASS_SECRET: DEV_AUTH_SECRET
  };
}

async function createStartedApp({
  env = {},
  profileProjector = null,
  passwordStrategy = null,
  recoverySender = null,
  confirmationSender = null,
  confirmationMode = null,
  invitationContextResolver = null,
  logger = null,
  configureExtensions = null,
  signInEvents = null,
  emailChangeSender = null,
  // The auth.local.backend to install: the file backend in the app's store directory unless a test gives its own.
  installBackend = (storeDir) => createLocalFileBackend({ storeDir })
} = {}) {
  const storeDir = await temporaryStoreDir("jskit-auth-local-");
  const backend = installBackend(storeDir);
  const extensions = createAuthExtensions();
  const runtimeLogger = logger || {
    info() {},
    warn() {},
    error() {},
    debug() {}
  };
  if (typeof configureExtensions === "function") configureExtensions(extensions, runtimeLogger);
  if (invitationContextResolver) {
    extensions.registerInvitationContextResolver({
      resolverId: "test.invitation",
      ...invitationContextResolver
    });
  }
  let authService = null;
  let actionExecutor = null;
  const probe = defineProvider({
    id: "test.auth.probe",
    requires: {
      actions: "runtime.actions",
      service: "auth.service"
    },
    setup({ actions, service }) {
      actionExecutor = actions;
      authService = service;
      return {};
    }
  });
  const inputs = {
    "runtime.app-root": storeDir,
    "runtime.env": {
    AUTH_LOCAL_STORE_DIR: storeDir,
    AUTH_LOCAL_RECOVERY_DEV_OUTPUT: "response",
    APP_PUBLIC_URL: "http://localhost:5173",
    // Registration signs in at once here; the email confirmation tests turn confirmation on.
    AUTH_LOCAL_EMAIL_CONFIRMATION: "false",
    APP_ENV: "test",
    ...env
    },
    "runtime.logger": runtimeLogger,
    "auth.extensions": extensions,
    "auth.local.backend": backend,
    ...(profileProjector ? { "auth.profile.projector": profileProjector } : {}),
    ...(passwordStrategy ? { "auth.local.password-strategy": passwordStrategy } : {}),
    ...(recoverySender !== null ? { "auth.local.recovery-sender": recoverySender } : {}),
    ...(confirmationSender !== null ? { "auth.local.confirmation-sender": confirmationSender } : {}),
    ...(confirmationMode !== null ? { "auth.local.confirmation-mode": confirmationMode } : {}),
    ...(signInEvents !== null ? { "auth.local.sign-in-events": signInEvents } : {}),
    ...(emailChangeSender !== null ? { "auth.local.email-change-sender": emailChangeSender } : {}),
  };
  const runtime = createCapabilityRuntime({
    inputs,
    providers: [
      EventProvider, ActionProvider,
      AuthLocalProvider,
      AuthFeature,
      probe
    ]
  });
  await runtime.start();
  startedRuntimes.push(runtime);
  return {
    actionExecutor,
    authService,
    backend,
    runtime,
    storeDir
  };
}

test("local auth provider registers, logs in, reads session, and logs out with file backend", async () => {
  const { actionExecutor, authService, storeDir } = await createStartedApp();
  const capabilities = authService.getCapabilities();
  assert.equal(capabilities.provider.id, "local");
  assert.equal(capabilities.features.password.login, true);
  assert.equal(capabilities.features.oauthLogin.enabled, false);

  const registered = await authService.register({
    email: "Ada@example.com",
    password: "correct horse battery staple",
    displayName: "Ada"
  });
  assert.equal(registered.actor.email, "ada@example.com");
  assert.equal(registered.actor.provider, "local");
  assert.equal(registered.requiresEmailConfirmation, false);

  const reply = createReplyFixture();
  authService.writeSessionCookies(reply, registered.session);
  assert.equal(Boolean(reply.cookies.jskit_local_access_token), true);
  assert.equal(Boolean(reply.cookies.jskit_local_refresh_token), true);

  const session = await authService.authenticateRequest({ cookies: reply.cookies });
  assert.equal(session.authenticated, true);
  assert.equal(session.actor.email, "ada@example.com");

  const definitions = actionExecutor.listDefinitions();
  assert.equal(definitions.some((definition) => definition.id === "auth.login.password"), true);
  const actionSession = await actionExecutor.execute({
    actionId: "auth.session.read",
    input: {},
    context: {
      channel: "internal",
      surface: "home",
      requestMeta: {
        request: { cookies: reply.cookies }
      }
    }
  });
  assert.equal(actionSession.authenticated, true);

  await authService.logout({ cookies: reply.cookies });
  const loggedOut = await authService.authenticateRequest({ cookies: reply.cookies });
  assert.equal(loggedOut.authenticated, false);
  assert.equal(loggedOut.clearSession, true);

  const usersFile = await fs.readFile(path.join(storeDir, "users.passwd"), "utf8");
  assert.match(usersFile, /^user:v1:/);
});

test("local file auth login-as issues native cookies for an existing user", async () => {
  const { authService } = await createStartedApp({
    env: devAuthEnv()
  });
  await authService.register({
    displayName: "Ada",
    email: "ada@example.com",
    password: "correct horse battery staple"
  });

  const impersonated = await authService.devLoginAs({
    email: "ADA@EXAMPLE.COM"
  }, createDevAuthExchangeRequest());
  assert.equal(impersonated.actor.email, "ada@example.com");
  assert.equal(impersonated.session.purpose, "dev-auth");
  assert.equal(authService.getCapabilities().features.devLoginAs, true);

  const reply = createReplyFixture();
  authService.writeSessionCookies(reply, impersonated.session);
  assert.equal(Boolean(reply.cookies.jskit_local_access_token), true);
  assert.equal(Boolean(reply.cookies.jskit_local_refresh_token), true);

  const authenticated = await authService.authenticateRequest(createLocalAuthRequest({
    cookies: reply.cookies
  }));
  assert.equal(authenticated.authenticated, true);
  assert.equal(authenticated.actor.email, "ada@example.com");
  assert.equal(authenticated.sessionPurpose, "dev-auth");
  assert.equal(authenticated.signIn.purpose, "dev-auth", "a development sign-in says so where its sign-in is told");
});

test("local login-as never invokes the mutating profile projector", async () => {
  const projectedProfile = {
    id: "app-user-ada",
    authProvider: "local",
    authProviderUserSid: "provider-user-ada",
    displayName: "Ada",
    email: "ada@example.com"
  };
  let findCalls = 0;
  let syncCalls = 0;
  const { authService } = await createStartedApp({
    env: devAuthEnv(),
    profileProjector: {
      async findByIdentity() {
        findCalls += 1;
        return projectedProfile;
      },
      async syncIdentityProfile(profile) {
        syncCalls += 1;
        return {
          ...projectedProfile,
          authProviderUserSid: profile.authProviderUserSid
        };
      }
    }
  });
  const registered = await authService.register({
    displayName: "Ada",
    email: "ada@example.com",
    password: "correct horse battery staple"
  });
  projectedProfile.authProviderUserSid = registered.actor.providerUserId;
  findCalls = 0;
  syncCalls = 0;

  const impersonated = await authService.devLoginAs({
    email: "ada@example.com"
  }, createDevAuthExchangeRequest());
  const reply = createReplyFixture();
  authService.writeSessionCookies(reply, impersonated.session);
  const authenticated = await authService.authenticateRequest(createLocalAuthRequest({
    cookies: reply.cookies
  }));

  assert.equal(impersonated.actor.id, "app-user-ada");
  assert.equal(authenticated.actor.id, "app-user-ada");
  assert.equal(findCalls, 2);
  assert.equal(syncCalls, 0);
});

test("local authentication without profile sync reads the existing profile", async () => {
  const projectedProfile = {
    id: "app-user-ada",
    authProvider: "local",
    authProviderUserSid: "",
    displayName: "Ada",
    email: "ada@example.com"
  };
  let existingProfile = projectedProfile;
  let syncCalls = 0;
  const { authService } = await createStartedApp({
    profileProjector: {
      async findByIdentity() {
        return existingProfile;
      },
      async syncIdentityProfile(profile) {
        syncCalls += 1;
        return { ...projectedProfile, authProviderUserSid: profile.authProviderUserSid };
      }
    }
  });
  const registered = await authService.register({
    displayName: "Ada",
    email: "ada@example.com",
    password: "correct horse battery staple"
  });
  const reply = createReplyFixture();
  authService.writeSessionCookies(reply, registered.session);
  const signedIn = createLocalAuthRequest({ cookies: reply.cookies });
  const refreshOnly = createLocalAuthRequest({
    cookies: { jskit_local_refresh_token: reply.cookies.jskit_local_refresh_token }
  });
  syncCalls = 0;

  for (const request of [signedIn, refreshOnly]) {
    const checked = await authService.authenticateRequest(request, { syncProfile: false });
    assert.equal(checked.authenticated, true);
    assert.equal(checked.actor.id, "app-user-ada");
  }
  assert.equal(syncCalls, 0);

  existingProfile = null;
  const unprojected = await authService.authenticateRequest(signedIn, { syncProfile: false });
  assert.equal(unprojected.authenticated, false, "A login without an app profile is not signed in without sync");
  assert.equal((await authService.authenticateRequest(signedIn)).actor.id, "app-user-ada");
  assert.equal(syncCalls, 1);
});

test("local login-as rejects missing, disabled, and unprojected users", async () => {
  const { authService, backend } = await createStartedApp({
    env: devAuthEnv(),
    profileProjector: {
      async findByIdentity() {
        return null;
      },
      async syncIdentityProfile() {
        throw new Error("preview login must not synchronize profiles");
      }
    }
  });
  const password = await hashPassword("stored password value");
  await backend.withTransaction(async (tx) => {
    await tx.users.create({
      disabled: false,
      displayName: "Unprojected",
      email: "unprojected@example.com",
      id: "usr_unprojected",
      password
    });
    await tx.users.create({
      disabled: true,
      displayName: "Disabled",
      email: "disabled@example.com",
      id: "usr_disabled",
      password
    });
  });

  for (const email of [
    "missing@example.com",
    "disabled@example.com",
    "unprojected@example.com"
  ]) {
    await assert.rejects(
      () => authService.devLoginAs({ email }, createDevAuthExchangeRequest()),
      /User not found/
    );
  }
});

test("local login-as rejects missing, incorrect, and non-loopback exchange authorization", async () => {
  const { authService } = await createStartedApp({
    env: devAuthEnv()
  });
  await authService.register({
    displayName: "Ada",
    email: "ada@example.com",
    password: "correct horse battery staple"
  });

  await assert.rejects(
    () => authService.devLoginAs({ email: "ada@example.com" }, createLocalAuthRequest()),
    /not authorized/
  );
  await assert.rejects(
    () => authService.devLoginAs({ email: "ada@example.com" }, createLocalAuthRequest({
      headers: {
        [DEV_AUTH_SECRET_HEADER]: "wrong-secret"
      }
    })),
    /not authorized/
  );
  await assert.rejects(
    () => authService.devLoginAs({ email: "ada@example.com" }, createDevAuthExchangeRequest({
      remoteAddress: "203.0.113.5"
    })),
    /localhost/
  );
});

test("local auth provider rejects dev login-as enablement in staging and production", async () => {
  for (const APP_ENV of ["staging", "production"]) {
    await assert.rejects(
      () => createStartedApp({
        env: {
          ...devAuthEnv(),
          AUTH_LOCAL_FILE_STAGING_OR_PRODUCTION_ACK: "true",
          AUTH_LOCAL_SESSION_SECRET: "production-session-secret",
          AUTH_LOCAL_RECOVERY_DEV_OUTPUT: "",
          APP_ENV, NODE_ENV: "production"
        }
      }),
      (error) => /^AUTH_DEV_BYPASS_ENABLED is for development only: remove it from staging and production\.$/u.test(
        String(error.details?.cause?.message || error.message || "")
      ),
      APP_ENV
    );
  }
});

// auth-provider-local-core 0.2.47 (JSKIT 0.2.111) made withRecords a method every auth.local.backend gives. An app's
// own backend without it started, and then every signed-in request failed ("backend.withRecords is not a function":
// 1,536 answers of 500 on one app); a backend without a method local auth calls now refuses to start, naming it, what
// it must do and the fix.
test("an installed auth.local.backend without withRecords or withTransaction refuses to start, naming each and what it must do", async () => {
  const startup = async (omitted) => {
    try {
      await createStartedApp({
        installBackend(storeDir) {
          const backend = { ...createLocalFileBackend({ storeDir }) };
          for (const name of omitted) delete backend[name];
          return backend;
        }
      });
      return "started";
    } catch (error) {
      return String(error.details?.cause?.message || error.message || "");
    }
  };
  const withTransaction = "withTransaction(callback) runs the callback in one transaction on the backend's records " +
    "and answers what it answered.";
  const withRecords = "withRecords(callback) runs the callback on the same records outside a transaction, each call " +
    "on its own, and answers what it answered: local auth reads each signed-in request's session and user through it " +
    "since @jskit-ai/auth-provider-local-core 0.2.47 (JSKIT 0.2.111). A backend with no cheaper reads can give its " +
    "withTransaction, as the file backend does.";
  const fix = "to the provider of auth.local.backend (@jskit-ai/auth-provider-local-core's CHANGELOG says how).";
  assert.equal(await startup(["withRecords"]), `The installed auth.local.backend has no withRecords. ${withRecords} Add it ${fix}`);
  assert.equal(await startup(["withTransaction", "withRecords"]),
    `The installed auth.local.backend has no withTransaction and no withRecords. ${withTransaction} ${withRecords} Add them ${fix}`);
  assert.equal(await startup([]), "started", "a backend with both starts");
});

// auth-provider-local-core 0.2.74 (JSKIT 0.2.184) made users.createFirst a record every auth.local.backend gives: an
// app's own backend without it would start, then fail its first registration; it now refuses to start, naming it.
test("an installed auth.local.backend whose records have no users.createFirst refuses to start, naming it and what it must do", async () => {
  const startup = async (omit) => {
    try {
      await createStartedApp({
        installBackend(storeDir) {
          const backend = createLocalFileBackend({ storeDir });
          const withoutCreateFirst = (records) => (omit ? { ...records, users: { ...records.users, createFirst: undefined } } : records);
          return {
            withTransaction: (callback) => backend.withTransaction((records) => callback(withoutCreateFirst(records))),
            withRecords: (callback) => backend.withRecords((records) => callback(withoutCreateFirst(records)))
          };
        }
      });
      return "started";
    } catch (error) {
      return String(error.details?.cause?.message || error.message || "");
    }
  };
  assert.equal(await startup(true),
    "The installed auth.local.backend's records have no users.createFirst. users.createFirst(input) creates the account " +
    "only while no account exists, and answers it, or null when one does: of two calls at once, on one server or two, " +
    "exactly one creates (since @jskit-ai/auth-provider-local-core 0.2.74, JSKIT 0.2.184). " +
    "Add it to the provider of auth.local.backend (@jskit-ai/auth-provider-local-core's CHANGELOG says how).");
  assert.equal(await startup(false), "started");
});

test("a production server with AUTH_LOCAL_RECOVERY_DEV_OUTPUT set refuses to start, saying what to remove", async () => {
  await assert.rejects(
    () => createStartedApp({
      env: {
        AUTH_LOCAL_FILE_STAGING_OR_PRODUCTION_ACK: "true",
        AUTH_LOCAL_SESSION_SECRET: "production-session-secret",
        AUTH_LOCAL_RECOVERY_DEV_OUTPUT: "log",
        APP_ENV: "production", NODE_ENV: "production"
      }
    }),
    (error) => String(error.details?.cause?.message || error.message || "") ===
      "AUTH_LOCAL_RECOVERY_DEV_OUTPUT is for development only and APP_ENV is production. " +
        "Remove it from the production environment."
  );
});

test("staging and production need AUTH_LOCAL_SESSION_SECRET, and AUTH_LOCAL_FILE_STAGING_OR_PRODUCTION_ACK on the file " +
  "backend, and have no password recovery without a sender", async () => {
  const appRoot = await temporaryStoreDir("jskit-auth-local-config-");
  const resolve = (env, { fileBackend = false, emailRecovery = false } = {}) => resolveLocalAuthConfig({
    appRoot,
    env: { AUTH_LOCAL_EMAIL_CONFIRMATION: "false", APP_PUBLIC_URL: "https://app.example.test", ...env },
    fileBackend,
    emailRecovery
  });
  for (const env of [STAGING, PRODUCTION]) {
    const { AUTH_LOCAL_FILE_STAGING_OR_PRODUCTION_ACK: _acknowledged, ...unacknowledged } = env;
    assert.throws(() => resolve(unacknowledged, { fileBackend: true }), {
      message: "AUTH_LOCAL_FILE_STAGING_OR_PRODUCTION_ACK is required to use the local file auth backend in staging and production."
    }, env.APP_ENV);
    assert.throws(() => resolve({ ...env, AUTH_LOCAL_FILE_STAGING_OR_PRODUCTION_ACK: "false" }, { fileBackend: true }),
      { message: /^AUTH_LOCAL_FILE_STAGING_OR_PRODUCTION_ACK is required/u }, env.APP_ENV);
    assert.equal(resolve(env, { fileBackend: true }).isStagingOrProduction, true, env.APP_ENV);
    assert.equal(resolve(unacknowledged).isStagingOrProduction, true, `${env.APP_ENV}: an installed backend needs no acknowledgement`);
    assert.throws(() => resolve({ ...env, AUTH_LOCAL_SESSION_SECRET: "" }), {
      message: "AUTH_LOCAL_SESSION_SECRET is required for local auth in staging and production."
    }, env.APP_ENV);
    assert.equal(resolve(env).recoveryEnabled, false, `${env.APP_ENV} without a recovery sender`);
    assert.equal(resolve(env, { emailRecovery: true }).recoveryEnabled, true, `${env.APP_ENV} with one`);
  }
  // Development and test need neither: they keep a generated session secret and recover through the log.
  for (const APP_ENV of ["development", "test"]) {
    const config = resolve({ APP_ENV }, { fileBackend: true });
    assert.equal(config.isStagingOrProduction, false, APP_ENV);
    assert.match(config.sessionSecret, /^[\w-]{43}$/u, APP_ENV);
    assert.equal(config.recoveryEnabled, true, APP_ENV);
  }
});

test("local auth provider applies auth service decorators for blocking and non-blocking hooks", async () => {
  const calls = [];
  const errors = [];
  const { authService } = await createStartedApp({
    logger: {
      info() {},
      warn(payload, message) {
        errors.push({ payload, message });
      },
      error() {},
      debug() {}
    },
    configureExtensions(extensions, runtimeLogger) {
      extensions.registerServiceDecorator(createLocalAuthRegisterHookDecorator({
          decoratorId: "test.auth.local.nonBlockingHook",
          order: 20,
          logger: runtimeLogger,
          hook: {
            hookId: "audit",
            blocking: false,
            async handle({ actor }) {
              calls.push({ hook: "audit", email: actor.email });
              throw new Error("audit unavailable");
            }
          }
        }));
      extensions.registerServiceDecorator(createLocalAuthRegisterHookDecorator({
          decoratorId: "test.auth.local.blockingHook",
          order: 10,
          logger: runtimeLogger,
          hook: {
            hookId: "permissions",
            blocking: true,
            async handle({ actor }) {
              calls.push({ hook: "permissions", email: actor.email });
              if (actor.displayName === "Block Permissions") {
                throw new Error("permission provisioning failed");
              }
            }
          }
        }));
    }
  });

  const registered = await authService.register({
    email: "hooks@example.com",
    password: "correct horse battery staple",
    displayName: "Hooks"
  });
  assert.equal(registered.actor.email, "hooks@example.com");
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(calls, [
    { hook: "permissions", email: "hooks@example.com" },
    { hook: "audit", email: "hooks@example.com" }
  ]);
  assert.equal(errors.length, 1);
  assert.equal(errors[0].message, "Non-blocking local auth register hook failed.");

  await assert.rejects(
    () =>
      authService.register({
        email: "blocked-hooks@example.com",
        password: "correct horse battery staple",
        displayName: "Block Permissions"
      }),
    /permission provisioning failed/
  );
});

test("local auth register hook decorators require explicit blocking mode", () => {
  assert.throws(
    () =>
      createLocalAuthRegisterHookDecorator({
        logger: silentLogger,
        hook: {
          hookId: "invalid",
          async handle() {}
        }
      }),
    /blocking to true or false/
  );
  assert.throws(
    () =>
      createLocalAuthRegisterHookDecorator({
        logger: silentLogger,
        hook: {
          hookId: "invalid",
          blocking: false
        }
      }),
    /handle must be a function/
  );
});

test("local auth register hook decorators require a logger for failed non-blocking hooks", () => {
  assert.throws(
    () =>
      createLocalAuthRegisterHookDecorator({
        hook: {
          hookId: "audit",
          blocking: false,
          async handle() {}
        }
      }),
    /createLocalAuthRegisterHookDecorator requires a logger/
  );
});

test("local auth provider accepts a custom password strategy capability", async () => {
  const passwordStrategy = {
    prefix: "strategy",
    async hashPassword(password) {
      return {
        algorithm: "test-password",
        version: "v1",
        salt: "",
        hash: `${this.prefix}-${password}`
      };
    },
    async verifyPassword(password, record) {
      return record?.algorithm === "test-password" && record?.hash === `${this.prefix}-${password}`;
    }
  };
  const { authService } = await createStartedApp({ passwordStrategy });

  await authService.register({
    email: "strategy@example.com",
    password: "strategy password value",
    displayName: "Strategy User"
  });

  const loggedIn = await authService.login({
    email: "strategy@example.com",
    password: "strategy password value"
  });

  assert.equal(loggedIn.actor.email, "strategy@example.com");
});

test("local auth password strategy supports partial overrides and rejects invalid methods", async () => {
  const strategy = normalizePasswordStrategy({
    verifyPassword(password, record) {
      return record === `custom:${this.realm}:${password}`;
    },
    realm: "users"
  });

  const defaultHashed = await strategy.hashPassword("new password value");
  assert.equal(await verifyPassword("new password value", defaultHashed), true);
  assert.equal(await strategy.verifyPassword("stored password value", "custom:users:stored password value"), true);

  const hashOnlyStrategy = normalizePasswordStrategy({
    async hashPassword(password) {
      return hashPassword(password);
    }
  });
  const hashOnlyRecord = await hashOnlyStrategy.hashPassword("hash only password");
  assert.equal(await hashOnlyStrategy.verifyPassword("hash only password", hashOnlyRecord), true);

  assert.throws(
    () => normalizePasswordStrategy("invalid"),
    /Local auth password strategy must be an object/
  );
  assert.throws(
    () => normalizePasswordStrategy(false),
    /Local auth password strategy must be an object/
  );
  assert.throws(
    () => normalizePasswordStrategy(0),
    /Local auth password strategy must be an object/
  );
  assert.throws(
    () => normalizePasswordStrategy([]),
    /Local auth password strategy must be an object/
  );
  assert.throws(
    () => normalizePasswordStrategy({ hashPassword: "invalid" }),
    /Local auth password strategy hashPassword must be a function/
  );
  assert.throws(
    () => normalizePasswordStrategy({ hashPassword: null }),
    /Local auth password strategy hashPassword must be a function/
  );
  assert.throws(
    () => normalizePasswordStrategy({ verifyPassword: "invalid" }),
    /Local auth password strategy verifyPassword must be a function/
  );
});

test("the file backend refuses a second account with an id or email with a coded conflict", async () => {
  const backend = createLocalFileBackend({ storeDir: await temporaryStoreDir("jskit-auth-duplicate-") });
  const account = (id, email) => backend.withTransaction((tx) => tx.users.create({ id, email, displayName: "Ada", password: "hash" }));
  await account("usr_first", "ada@example.com");
  const conflict = { status: 409, code: "auth.local.accounts.exists", message: "An account with this id or email already exists." };
  await assert.rejects(account("usr_second", "ada@example.com"), conflict);
  await assert.rejects(account("usr_first", "other@example.com"), conflict);
});

test("local auth login verifies password and creates session in one backend transaction", async () => {
  const password = await hashPassword("current password value");
  let transactions = 0;
  let sessionCreated = false;
  const backend = createLocalFileBackend({
    storeDir: await temporaryStoreDir("jskit-auth-login-tx-")
  });
  await backend.withTransaction((tx) =>
    tx.users.create({
      id: "usr_login_tx",
      email: "tx@example.com",
      displayName: "Transaction User",
      password
    })
  );
  const wrappedBackend = {
    async withTransaction(callback) {
      transactions += 1;
      return backend.withTransaction(async (tx) => {
        const result = await callback({
          ...tx,
          sessions: {
            ...tx.sessions,
            async create(input) {
              sessionCreated = true;
              return tx.sessions.create(input);
            }
          }
        });
        return result;
      });
    }
  };
  const authService = createLocalAuthService({
    ...localServiceOptions(),
    backend: wrappedBackend
  });

  const result = await authService.login({
    email: "tx@example.com",
    password: "current password value"
  });

  assert.equal(result.actor.email, "tx@example.com");
  assert.equal(transactions, 1);
  assert.equal(sessionCreated, true);
});

test("local auth service accepts a custom stored-password format", async () => {
  const passwordRecords = [];
  const sessions = [];
  const authService = createLocalAuthService({
    ...localServiceOptions(),
    backend: {
      async withTransaction(callback) {
        return callback({
          users: {
            // The first-account check reads this at the first registration, in development too.
            async hasAny() {
              return true;
            },
            async findByEmail(email) {
              if (email !== "existing@example.com") {
                return null;
              }
              return {
                id: "usr_existing",
                email,
                displayName: "Existing User",
                password: "custom:existing@example.com:stored-password",
                disabled: false
              };
            },
            async findById(userId) {
              if (userId !== "usr_existing") {
                return null;
              }
              return {
                id: "usr_existing",
                email: "existing@example.com",
                displayName: "Existing User",
                password: passwordRecords.at(-1) || "custom:existing@example.com:stored-password",
                disabled: false
              };
            },
            async create(input) {
              passwordRecords.push(input.password);
              return input;
            },
            async updatePassword(_userId, password) {
              passwordRecords.push(password);
              return {
                id: "usr_existing",
                email: "existing@example.com",
                displayName: "Existing User",
                password,
                disabled: false
              };
            },
            async updateProfile() {
              throw new Error("not needed");
            }
          },
          sessions: {
            async create(input) {
              sessions.push(input);
              return {
                ...input,
                createdAt: new Date().toISOString(),
                revokedAt: ""
              };
            },
            async findById() {
              return null;
            },
            async findByTokenHash() {
              return null;
            },
            async revoke() {
              return null;
            },
            async revokeForUser() {
              return 0;
            }
          },
          recovery: {
            async create() {},
            async findByTokenHash() {
              return null;
            },
            async consume() {
              return null;
            },
            async consumeForUser() {
              return 0;
            }
          },
          signInFailures: {
            async find() {
              return null;
            },
            async save(record) {
              return record;
            },
            async clear() {
              return 0;
            },
            async deleteBefore() {
              return 0;
            }
          }
        });
      }
    },
    passwordStrategy: {
      async verifyPassword(password, record) {
        return record === `custom:existing@example.com:${password}`;
      }
    }
  });

  const existingLogin = await authService.login({
    email: "existing@example.com",
    password: "stored-password"
  });
  assert.equal(existingLogin.actor.providerUserId, "usr_existing");
  assert.equal(sessions.length, 1);

  await authService.register({
    email: "new@example.com",
    password: "new-password",
    displayName: "New User"
  });
  assert.equal(passwordRecords.length, 1);
  assert.equal(passwordRecords[0].algorithm, "scrypt");
  assert.equal(sessions.length, 2);
});

test("local auth password strategy handles register, reset, login, and change password paths", async () => {
  const hashCalls = [];
  const verifyCalls = [];
  const encodePassword = (password) => Buffer.from(String(password), "utf8").toString("base64url");
  const passwordStrategy = {
    async hashPassword(password) {
      hashCalls.push(password);
      return {
        algorithm: "strategy-password",
        version: "v1",
        salt: "",
        hash: encodePassword(password)
      };
    },
    async verifyPassword(password, record) {
      verifyCalls.push({
        password,
        hash: record?.hash || ""
      });
      return (
        record?.algorithm === "strategy-password" &&
        record.hash === encodePassword(password)
      );
    }
  };
  const { authService } = await createStartedApp({ passwordStrategy });

  await authService.register({
    email: "strategy-paths@example.com",
    password: "original password value",
    displayName: "Strategy Paths"
  });
  await authService.login({
    email: "strategy-paths@example.com",
    password: "original password value"
  });

  const resetRequest = await authService.requestPasswordReset({
    email: "strategy-paths@example.com"
  });
  const recoveryToken = new URL(resetRequest.recoveryUrl).searchParams.get("token");
  const recovery = await authService.completePasswordRecovery({
    code: recoveryToken,
    type: "recovery"
  });
  const recoveryReply = createReplyFixture();
  authService.writeSessionCookies(recoveryReply, recovery.session);
  await authService.resetPassword(
    {
      password: "reset password value"
    },
    {
      cookies: recoveryReply.cookies
    }
  );

  const resetLogin = await authService.login({
    email: "strategy-paths@example.com",
    password: "reset password value"
  });
  const normalReply = createReplyFixture();
  authService.writeSessionCookies(normalReply, resetLogin.session);
  await authService.changePassword(
    {
      cookies: normalReply.cookies
    },
    {
      currentPassword: "reset password value",
      newPassword: "changed password value"
    }
  );
  await authService.login({
    email: "strategy-paths@example.com",
    password: "changed password value"
  });

  assert.deepEqual(hashCalls, [
    "original password value",
    "reset password value",
    "changed password value"
  ]);
  assert.deepEqual(verifyCalls.map((call) => call.password), [
    "original password value",
    "reset password value",
    "reset password value",
    "changed password value"
  ]);
});

test("local auth provider completes recovery through a recovery-scoped session", async () => {
  const { authService } = await createStartedApp();
  await authService.register({
    email: "Recovery@example.com",
    password: "correct horse battery staple",
    displayName: "Recovery User"
  });

  const normalReply = createReplyFixture();
  const normalLogin = await authService.login({
    email: "recovery@example.com",
    password: "correct horse battery staple"
  });
  authService.writeSessionCookies(normalReply, normalLogin.session);
  normalReply.cookies.jskit_local_recovery_token = normalReply.cookies.jskit_local_access_token;
  await assert.rejects(
    () =>
      authService.resetPassword(
        {
          password: "not allowed value"
        },
        {
          cookies: normalReply.cookies
        }
      ),
    /Recovery session required/
  );

  const resetRequest = await authService.requestPasswordReset({
    email: "recovery@example.com"
  });
  assert.match(resetRequest.recoveryUrl, /^http:\/\/localhost:5173\/auth\/reset-password\?/);
  const token = new URL(resetRequest.recoveryUrl).searchParams.get("token");
  const recovery = await authService.completePasswordRecovery({
    code: token,
    type: "recovery"
  });
  assert.equal(recovery.actor.email, "recovery@example.com");

  const reply = createReplyFixture();
  authService.writeSessionCookies(reply, recovery.session);
  assert.equal(Boolean(reply.cookies.jskit_local_recovery_token), true);
  assert.equal(Boolean(reply.cookies.jskit_local_refresh_token), true);

  const generalSession = await authService.authenticateRequest({ cookies: reply.cookies });
  assert.equal(generalSession.authenticated, false);
  assert.equal(generalSession.clearSession, false);

  await authService.resetPassword(
    {
      password: "updated password value"
    },
    {
      cookies: reply.cookies
    }
  );

  await assert.rejects(
    () =>
      authService.login({
        email: "recovery@example.com",
        password: "correct horse battery staple"
      }),
    /Invalid email or password/
  );
  const login = await authService.login({
    email: "recovery@example.com",
    password: "updated password value"
  });
  assert.equal(login.actor.email, "recovery@example.com");
});

test("local auth reset invalidates the user's other password resets and leaves their other kinds of token open", async () => {
  const { authService, backend } = await createStartedApp();
  await authService.register({
    email: "recovery-tokens@example.com",
    password: "correct horse battery staple",
    displayName: "Recovery Tokens"
  });
  // An application's own kind of recovery token, such as a sign-in link, told apart by its id's prefix.
  await backend.withTransaction(async (tx) => {
    const user = await tx.users.findByEmail("recovery-tokens@example.com");
    await tx.recovery.create({ id: "magic_link", userId: user.id, tokenHash: "hash-magic-link", expiresAt: new Date(Date.now() + 3_600_000).toISOString() });
  });

  const firstResetRequest = await authService.requestPasswordReset({
    email: "recovery-tokens@example.com"
  });
  const secondResetRequest = await authService.requestPasswordReset({
    email: "recovery-tokens@example.com"
  });
  const firstToken = new URL(firstResetRequest.recoveryUrl).searchParams.get("token");
  const secondToken = new URL(secondResetRequest.recoveryUrl).searchParams.get("token");

  const recovery = await authService.completePasswordRecovery({
    code: firstToken,
    type: "recovery"
  });
  const reply = createReplyFixture();
  authService.writeSessionCookies(reply, recovery.session);
  await authService.resetPassword(
    {
      password: "updated password value"
    },
    {
      cookies: reply.cookies
    }
  );

  await assert.rejects(
    () =>
      authService.completePasswordRecovery({
        code: secondToken,
        type: "recovery"
      }),
    /Recovery token is invalid or expired/
  );
  const link = await backend.withTransaction((tx) => tx.recovery.findByTokenHash("hash-magic-link"));
  assert.equal(link.usedAt, "", "the reset leaves the sign-in link open");
});

test("local auth provider changes password through the account-security contract", async () => {
  const { authService } = await createStartedApp();
  const registered = await authService.register({
    email: "Security@example.com",
    password: "correct horse battery staple",
    displayName: "Security User"
  });
  const reply = createReplyFixture();
  authService.writeSessionCookies(reply, registered.session);

  await assert.rejects(
    () =>
      authService.changePassword(
        {
          cookies: reply.cookies
        },
        {
          currentPassword: "wrong password value",
          newPassword: "updated password value"
        }
      ),
    /Current password is invalid/
  );

  await authService.changePassword(
    {
      cookies: reply.cookies
    },
    {
      currentPassword: "correct horse battery staple",
      newPassword: "updated password value"
    }
  );

  await assert.rejects(
    () =>
      authService.login({
        email: "security@example.com",
        password: "correct horse battery staple"
      }),
    /Invalid email or password/
  );
  const login = await authService.login({
    email: "security@example.com",
    password: "updated password value"
  });
  assert.equal(login.actor.email, "security@example.com");
});

test("local auth provider projects app profile when auth.profile.projector is installed", async () => {
  const projectedProfiles = [];
  const { authService } = await createStartedApp({
    profileProjector: {
      async findByIdentity() {
        return null;
      },
      async syncIdentityProfile(profile) {
        projectedProfiles.push(profile);
        return {
          ...profile,
          id: "app-user-1",
          profileSource: "users"
        };
      }
    }
  });
  assert.equal(authService.getCapabilities().features.appProfileProjection, true);

  const registered = await authService.register({
    email: "projected@example.com",
    password: "projected password",
    displayName: "Projected"
  });

  assert.equal(registered.actor.id, "app-user-1");
  assert.equal(registered.actor.providerUserId, projectedProfiles[0].authProviderUserSid);
  assert.equal(registered.actor.appUserId, "app-user-1");
  assert.equal(registered.actor.profileSource, "users");
});

test("local auth provider passes resolved invitation context into profile projection during registration", async () => {
  const resolverCalls = [];
  const projectionCalls = [];
  const { authService } = await createStartedApp({
    invitationContextResolver: {
      async resolveInvitationContext(invitation) {
        resolverCalls.push(invitation);
        return {
          token: invitation.token,
          workspaceId: "workspace-7",
          workspaceSlug: "acme",
          workspaceName: "Acme",
          email: invitation.email,
          roleSid: "member",
          expiresAt: "2030-01-01T00:00:00.000Z"
        };
      }
    },
    profileProjector: {
      async findByIdentity() {
        return null;
      },
      async syncIdentityProfile(profile, options) {
        projectionCalls.push({ profile, options });
        return {
          ...profile,
          id: "invited-app-user",
          profileSource: "users"
        };
      }
    }
  });

  const registered = await authService.register({
    email: "Invitee@Example.com",
    password: "invited password",
    displayName: "Invited",
    invitation: {
      token: "invite-token",
      source: "workspace-invite"
    }
  });

  assert.deepEqual(resolverCalls, [
    {
      token: "invite-token",
      source: "workspace-invite",
      email: "invitee@example.com"
    }
  ]);
  assert.equal(projectionCalls.length, 1);
  assert.equal(projectionCalls[0].profile.email, "invitee@example.com");
  assert.deepEqual(projectionCalls[0].options, {
    source: "workspace-invite",
    invitation: {
      token: "invite-token",
      workspaceId: "workspace-7",
      workspaceSlug: "acme",
      workspaceName: "Acme",
      email: "invitee@example.com",
      roleSid: "member",
      expiresAt: "2030-01-01T00:00:00.000Z"
    }
  });
  assert.equal(registered.actor.appUserId, "invited-app-user");
});

test("local auth provider requires an explicit public URL for email recovery", async () => {
  await assert.rejects(
    () => createStartedApp({
      env: { APP_PUBLIC_URL: "" },
      recoverySender: async () => {}
    }),
    /APP_PUBLIC_URL is required when local auth email recovery is configured/
  );
});

// The file backend waits 25 ms between attempts at a held lock.
function lockWaits(t) {
  const setTimeoutSpy = t.mock.method(globalThis, "setTimeout");
  return () => setTimeoutSpy.mock.calls.filter((call) => call.arguments[1] === 25).length;
}

test("local file backend recovers stale transaction locks", async (t) => {
  const waits = lockWaits(t);
  const storeDir = await temporaryStoreDir("jskit-auth-local-");
  await fs.mkdir(storeDir, { recursive: true });
  const lockPath = path.join(storeDir, "store.lock");
  await fs.writeFile(lockPath, "0:stale\n", "utf8");
  const staleTime = new Date(Date.now() - 60_000);
  await fs.utimes(lockPath, staleTime, staleTime);

  const backend = createLocalFileBackend({ storeDir });
  await backend.withTransaction(async (tx) => {
    await tx.users.create({
      id: "usr_stale_lock",
      email: "stale-lock@example.com",
      displayName: "Stale Lock",
      password: {
        algorithm: "test",
        version: "1",
        salt: "salt",
        hash: "hash"
      }
    });
  });

  const user = await backend.withTransaction((tx) => tx.users.findByEmail("stale-lock@example.com"));
  assert.equal(user.id, "usr_stale_lock");
  assert.equal(waits(), 0, "A crashed holder's lock is taken over without waiting");
});

// The bound only turns a regression (the second transaction neither waiting nor running) into a failure, not a hang.
test("local file backend never takes over a lock whose process is alive, however old", { timeout: 10_000 }, async (t) => {
  const waits = lockWaits(t);
  const storeDir = await temporaryStoreDir("jskit-auth-local-live-");
  const lockPath = path.join(storeDir, "store.lock");
  const backend = createLocalFileBackend({ storeDir });
  const order = [];
  let second;
  await backend.withTransaction(async () => {
    // This process holds the lock; make it look as old as a crashed one.
    const old = new Date(Date.now() - 60_000);
    await fs.utimes(lockPath, old, old);
    second = backend.withTransaction(async () => {
      order.push("second");
    });
    while (waits() === 0 && order.length === 0) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    order.push("first");
  });
  await second;
  assert.deepEqual(order, ["first", "second"]);
});

test("local file backend replays a pending multi-file transaction journal before reads", async () => {
  const sourceDir = await temporaryStoreDir("jskit-auth-local-source-");
  const sourceBackend = createLocalFileBackend({ storeDir: sourceDir });
  await sourceBackend.withTransaction(async (tx) => {
    await tx.users.create({
      id: "usr_journal",
      email: "journal@example.com",
      displayName: "Journal User",
      password: {
        algorithm: "test",
        version: "1",
        salt: "salt",
        hash: "hash"
      }
    });
    await tx.sessions.create({
      id: "ses_journal",
      userId: "usr_journal",
      tokenHash: "session_hash",
      expiresAt: new Date(Date.now() + 60_000).toISOString()
    });
    await tx.recovery.create({
      id: "rec_journal",
      userId: "usr_journal",
      tokenHash: "recovery_hash",
      expiresAt: new Date(Date.now() + 60_000).toISOString()
    });
  });

  const storeDir = await temporaryStoreDir("jskit-auth-local-journal-");
  const files = await Promise.all(
    ["users.passwd", "sessions.passwd", "recovery.passwd"].map(async (name) => ({
      name,
      content: Buffer.from(await fs.readFile(path.join(sourceDir, name), "utf8"), "utf8").toString("base64url")
    }))
  );
  await fs.writeFile(
    path.join(storeDir, "transaction.journal"),
    `${JSON.stringify({
      version: 1,
      files
    })}\n`,
    "utf8"
  );

  const backend = createLocalFileBackend({ storeDir });
  const recovered = await backend.withTransaction(async (tx) => ({
    user: await tx.users.findByEmail("journal@example.com"),
    session: await tx.sessions.findByTokenHash("session_hash"),
    recovery: await tx.recovery.findByTokenHash("recovery_hash")
  }));

  assert.equal(recovered.user.id, "usr_journal");
  assert.equal(recovered.session.id, "ses_journal");
  assert.equal(recovered.recovery.id, "rec_journal");
  await assert.rejects(() => fs.stat(path.join(storeDir, "transaction.journal")), { code: "ENOENT" });
});

test("a production server without accounts refuses a first registration without its setup code", async () => {
  const app = await createStartedApp({
    env: { APP_ENV: "production", NODE_ENV: "production", AUTH_LOCAL_SESSION_SECRET: "fixture-session-secret", AUTH_LOCAL_RECOVERY_DEV_OUTPUT: "" }
  });
  assert.equal(app.authService.getCapabilities().features.firstAccountSetupCode, true);
  await assert.rejects(
    () => app.authService.register({ email: "first@example.com", password: "correct horse battery staple" }),
    { status: 403, code: "auth.local.setup.codeRequired" }
  );
  const owner = await app.authService.register({
    email: "first@example.com",
    password: "correct horse battery staple",
    setupCode: await firstAccountSetupCode(app.storeDir)
  });
  assert.equal(owner.actor.email, "first@example.com");
  assert.equal(app.authService.getCapabilities().features.firstAccountSetupCode, false);
});

test("production sessions use host-only __Host- cookies and ignore the old names", async (t) => {
  const app = await createStartedApp({
    env: { APP_ENV: "production", NODE_ENV: "production", AUTH_LOCAL_SESSION_SECRET: "fixture-session-secret", AUTH_LOCAL_RECOVERY_DEV_OUTPUT: "" }
  });
  t.after(() => removeStartedApp(app));
  const registered = await app.authService.register({
    email: "host@example.com",
    password: "correct horse battery staple",
    setupCode: await firstAccountSetupCode(app.storeDir)
  });
  const reply = createReplyFixture();
  app.authService.writeSessionCookies(reply, registered.session);
  assert.deepEqual(Object.keys(reply.cookies).sort(), ["__Host-jskit_local_access_token", "__Host-jskit_local_refresh_token"]);
  for (const options of Object.values(reply.cookieOptions)) {
    assert.equal(options.secure, true);
    assert.equal(options.path, "/");
    assert.equal(options.domain, undefined);
  }
  assert.equal((await app.authService.authenticateRequest({ cookies: reply.cookies })).authenticated, true);
  const oldNames = {
    jskit_local_access_token: reply.cookies["__Host-jskit_local_access_token"],
    jskit_local_refresh_token: reply.cookies["__Host-jskit_local_refresh_token"]
  };
  assert.equal((await app.authService.authenticateRequest({ cookies: oldNames })).authenticated, false);
});

test("an installed auth.local.sign-in-events is given each sign-in event, and without one each is logged", async (t) => {
  const PASSWORD = "correct horse battery staple";
  const events = [];
  const app = await createStartedApp({ signInEvents: async (event) => { events.push(event); } });
  t.after(() => removeStartedApp(app));
  const ada = (await app.authService.register({ email: "ada@example.com", password: PASSWORD })).actor.providerUserId;
  await assert.rejects(app.authService.login({ email: "ada@example.com", password: "a wrong password" }), { status: 401 });
  // Stopping waits for the events still being handed over.
  await app.runtime.shutdown();
  assert.deepEqual(events.map(({ type, method, reason = "", userId }) => [type, method, reason, userId]), [
    ["signedIn", "registration", "", ada],
    ["failed", "password", "invalidCredentials", ada]
  ]);

  const logs = [];
  const logged = await createStartedApp({
    logger: { info: (fields, message) => logs.push([message, fields?.signInEvent?.method]), warn() {}, error() {}, debug() {} }
  });
  t.after(() => removeStartedApp(logged));
  await logged.authService.register({ email: "ada@example.com", password: PASSWORD });
  await logged.runtime.shutdown();
  assert.deepEqual(logs.filter(([message]) => String(message).startsWith("Local auth sign-in")),
    [["Local auth sign-in: signedIn.", "registration"]]);
});

test("an installed auth.local.email-change-sender sends as APP_ENV says; without one, development and test log the links and staging and production have none",
  async (t) => {
    const PASSWORD = "correct horse battery staple";
    const account = async (app, id, email) => {
      await app.backend.withTransaction(async (tx) => tx.users.create({ id, email, displayName: id, password: await hashPassword(PASSWORD) }));
      return id;
    };
    const stagingOrProduction = { AUTH_LOCAL_EMAIL_CONFIRMATION: "", AUTH_LOCAL_SELF_REGISTRATION: "false" };

    // Production sends each link to its address.
    const sent = [];
    const production = await createStartedApp({ env: { ...PRODUCTION, ...stagingOrProduction }, emailChangeSender: async (delivery) => { sent.push(delivery); } });
    t.after(() => removeStartedApp(production));
    assert.equal(production.authService.getCapabilities().features.emailChange, true);
    await production.authService.requestEmailChangeForUser({ userId: await account(production, "usr_ada", "ada@example.com"), email: "ada.new@example.com" });
    // Stopping waits for the links still being sent.
    await production.runtime.shutdown();
    assert.deepEqual(sent.map(({ type, email, originalEmail, currentEmail }) => [type, email, originalEmail, currentEmail]),
      [["confirmation", "ada.new@example.com", "", "ada@example.com"]]);
    assert.match(sent[0].confirmationUrl, /^http:\/\/localhost:5173\/auth\/email-change\?token=/u);

    // Test (as development) logs the link an installed sender would send, and sends nothing.
    const logs = [];
    const logger = { info: (details, message) => logs.push({ details, message }), warn() {}, error() {}, debug() {} };
    const copy = await createStartedApp({ emailChangeSender: async (delivery) => { sent.push(delivery); }, logger });
    t.after(() => removeStartedApp(copy));
    await copy.authService.requestEmailChangeForUser({ userId: await account(copy, "usr_bob", "bob@example.com"), email: "bob.new@example.com" });
    await copy.runtime.shutdown();
    assert.equal(sent.length, 1, "nothing more sent");
    const [link] = logs.filter(({ message }) => String(message).includes("the email change email"));
    assert.equal(link.message, "Test: the email change email to bob.new@example.com was logged, not sent.");
    assert.match(link.details.confirmationUrl, /\/auth\/email-change\?token=/u);

    // Without one, development and test log each link.
    logs.length = 0;
    const logged = await createStartedApp({ logger });
    t.after(() => removeStartedApp(logged));
    await logged.authService.requestEmailChangeForUser({ userId: await account(logged, "usr_eve", "eve@example.com"), email: "eve.new@example.com" });
    await logged.runtime.shutdown();
    assert.deepEqual(logs.filter(({ message }) => String(message).startsWith("Local auth email change")).map(({ details, message }) => [message, details.email]),
      [["Local auth email change: confirmation.", "eve.new@example.com"]]);

    // Staging and production without one offer no email change, and a sender needs the public URL its links name.
    for (const env of [STAGING, PRODUCTION]) {
      const without = await createStartedApp({ env: { ...env, ...stagingOrProduction } });
      t.after(() => removeStartedApp(without));
      assert.equal(without.authService.getCapabilities().features.emailChange, false, env.APP_ENV);
      for (const asked of [
        without.authService.requestEmailChange({ cookies: {} }, { email: "x@example.com", password: PASSWORD }),
        without.authService.requestEmailChangeForUser({ userId: "usr_any", email: "x@example.com" }),
        without.authService.confirmEmailChange({ token: "any" })
      ]) {
        await assert.rejects(asked, { status: 501, code: "AUTH_OPERATION_UNSUPPORTED" });
      }
      await without.runtime.shutdown();
    }
    await assert.rejects(
      () => createStartedApp({ env: { APP_PUBLIC_URL: "" }, emailChangeSender: async () => {} }),
      /APP_PUBLIC_URL is required when local auth emails email change links/u
    );
  });

test("local recovery uses the application sender without returning or logging its token", async (t) => {
  const messages = [];
  const logs = [];
  const app = await createStartedApp({
    env: { APP_ENV: "production", NODE_ENV: "production", AUTH_LOCAL_SESSION_SECRET: "fixture-session-secret", AUTH_LOCAL_RECOVERY_DEV_OUTPUT: "" },
    recoverySender: async (message) => { messages.push(message); },
    logger: { info: (...args) => logs.push(args), warn() {}, error() {}, debug() {} }
  });
  t.after(() => removeStartedApp(app));
  await app.authService.register({
    email: "sender@example.com",
    password: "correct horse battery staple",
    setupCode: await firstAccountSetupCode(app.storeDir)
  });
  assert.equal(app.authService.getCapabilities().features.passwordRecovery.delivery, "email");
  const result = await app.authService.requestPasswordReset({ email: "sender@example.com" });
  assert.equal(result.recoveryUrl, undefined);
  const unknown = await app.authService.requestPasswordReset({ email: "absent@example.com" });
  assert.deepEqual(unknown, result);
  // The email is sent after the answer.
  await eventually(() => messages.length === 1);
  assert.equal(messages[0].email, "sender@example.com");
  assert.match(messages[0].recoveryUrl, /^http:\/\/localhost:5173\/auth\/reset-password\?/);
  assert.equal(JSON.stringify(logs).includes(messages[0].recoveryUrl), false);
  const token = new URL(messages[0].recoveryUrl).searchParams.get("token");
  const recovery = await app.authService.completePasswordRecovery({ code: token, type: "recovery" });
  assert.equal(recovery.actor.email, "sender@example.com");
  // Stopping waits for every email local auth started: the unknown email's sent nothing.
  await app.runtime.shutdown();
  assert.equal(messages.length, 1);
});

test("staging sends an installed sender's emails only to STAGING_EMAIL_TO, naming whom each was for, and keeps the links out of the answers", async (t) => {
  const sent = [];
  const logs = [];
  const app = await createStartedApp({
    env: { ...STAGING, AUTH_LOCAL_EMAIL_CONFIRMATION: "", APP_PUBLIC_URL: "https://app.example.test", STAGING_EMAIL_TO: "qa@example.test" },
    recoverySender: async (message) => { sent.push(message); },
    confirmationSender: async (message) => { sent.push(message); },
    logger: { info: (details, message) => logs.push({ details, message }), warn() {}, error() {}, debug() {} }
  });
  t.after(() => removeStartedApp(app));
  await app.authService.register({
    email: "owner@example.com",
    password: "correct horse battery staple",
    setupCode: await firstAccountSetupCode(app.storeDir)
  });
  const registered = await app.authService.register({ email: "tester@example.com", password: "correct horse battery staple" });
  assert.equal(registered.requiresEmailConfirmation, true);
  assert.equal(Object.hasOwn(registered, "confirmationUrl"), false);
  const reset = await app.authService.requestPasswordReset({ email: "owner@example.com" });
  assert.equal(reset.recoveryUrl, undefined);
  // The reset's email is sent after the answer.
  await eventually(() => sent.length === 2);
  assert.deepEqual(sent.map(({ email, originalEmail }) => [email, originalEmail]), [
    ["qa@example.test", "tester@example.com"],
    ["qa@example.test", "owner@example.com"]
  ], "every email goes to STAGING_EMAIL_TO, naming whom it was for");
  assert.deepEqual(logs.filter(({ details }) => details?.kind === "email").map(({ message }) => message), [
    "Staging: the email confirmation email to *@example.com was sent to *@example.test (STAGING_EMAIL_TO) instead.",
    "Staging: the password reset email to *@example.com was sent to *@example.test (STAGING_EMAIL_TO) instead."
  ]);
  // The links reach the tester's inbox: they confirm the registration and reset the password.
  const confirmationToken = new URL(sent[0].confirmationUrl).searchParams.get("confirmation_token");
  const confirmed = await app.authService.confirmRegistration({ token: confirmationToken, password: "correct horse battery staple" });
  assert.equal(confirmed.actor.email, "tester@example.com");
  const recovery = await app.authService.completePasswordRecovery({
    code: new URL(sent[1].recoveryUrl).searchParams.get("token"),
    type: "recovery"
  });
  assert.equal(recovery.actor.email, "owner@example.com");
});

test("staging without STAGING_EMAIL_TO, development and test log the emails an installed sender would send, and send none", async (t) => {
  for (const [name, env] of [
    ["staging", { ...STAGING, APP_PUBLIC_URL: "https://app.example.test" }],
    ["development", { APP_ENV: "development", AUTH_LOCAL_RECOVERY_DEV_OUTPUT: "" }],
    ["test", { AUTH_LOCAL_RECOVERY_DEV_OUTPUT: "" }]
  ]) {
    await t.test(name, async () => {
      const sent = [];
      const logs = [];
      const app = await createStartedApp({
        env,
        recoverySender: async (message) => { sent.push(message); },
        logger: { info: (details, message) => logs.push({ details, message }), warn() {}, error() {}, debug() {} }
      });
      await app.authService.register({
        email: "owner@example.com",
        password: "correct horse battery staple",
        ...(name === "staging" ? { setupCode: await firstAccountSetupCode(app.storeDir) } : {})
      });
      const reset = await app.authService.requestPasswordReset({ email: "owner@example.com" });
      assert.equal(reset.recoveryUrl, undefined);
      const logged = () => logs.filter(({ details }) => details?.kind === "email");
      await eventually(() => logged().length === 1);
      await app.runtime.shutdown();
      assert.deepEqual(sent, [], "nothing sent");
      const [{ details, message }] = logged();
      assert.equal(details.to, name === "staging" ? "*@example.com" : "owner@example.com");
      assert.equal(message, {
        staging: "Staging: the password reset email to *@example.com was logged, not sent: STAGING_EMAIL_TO is not set.",
        development: "Development: the password reset email to owner@example.com was logged, not sent.",
        test: "Test: the password reset email to owner@example.com was logged, not sent."
      }[name]);
      // The logged link works: the tester follows it.
      assert.match(details.recoveryUrl, /\/auth\/reset-password\?/u);
    });
  }
});

test("a failing recovery sender is logged, never answered", async (t) => {
  const logs = [];
  const errors = [];
  const failure = new Error("delivery unavailable");
  const app = await createStartedApp({
    env: PRODUCTION,
    recoverySender: async () => { throw failure; },
    logger: { info: (...args) => logs.push(args), warn() {}, error: (...args) => errors.push(args), debug() {} }
  });
  t.after(() => removeStartedApp(app));
  await app.authService.register({
    email: "failure@example.com",
    password: "correct horse battery staple",
    setupCode: await firstAccountSetupCode(app.storeDir)
  });
  // The requester gets the answer every email gets: a failure only an account's email can have says nothing.
  const answer = await app.authService.requestPasswordReset({ email: "failure@example.com" });
  assert.deepEqual(answer, await app.authService.requestPasswordReset({ email: "nobody@example.com" }));
  assert.equal(answer.messageCode, "auth.local.recovery.requested");
  await eventually(() => errors.length === 1);
  assert.deepEqual(errors, [[{ err: failure, email: "failure@example.com" }, "Sending the password reset email failed."]]);
  assert.equal([...logs, ...errors].some((args) => JSON.stringify(args).includes("recoveryUrl")), false);
  assert.equal([...logs, ...errors].some((args) => JSON.stringify(args).includes("reset-password?token")), false);
});

test("stopping the server waits for a password reset email still being sent", async (t) => {
  const started = [];
  const sent = [];
  const { promise: sending, resolve: finishSending } = Promise.withResolvers();
  const app = await createStartedApp({
    env: PRODUCTION,
    recoverySender: async ({ email }) => {
      started.push(email);
      await sending;
      sent.push(email);
    }
  });
  t.after(() => removeStartedApp(app));
  await app.authService.register({
    email: "late@example.com",
    password: "correct horse battery staple",
    setupCode: await firstAccountSetupCode(app.storeDir)
  });
  await app.authService.requestPasswordReset({ email: "late@example.com" });
  await eventually(() => started.length === 1);

  let stopped = false;
  const stopping = app.runtime.shutdown().then(() => {
    stopped = true;
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(stopped, false, "the server stops only once the email is sent");
  finishSending();
  await stopping;
  assert.deepEqual(sent, ["late@example.com"]);
});

test("in production, email confirmation needs an auth.local.confirmation-sender, or startup stops saying what to do", async () => {
  const production = {
    APP_ENV: "production", NODE_ENV: "production",
    AUTH_LOCAL_SESSION_SECRET: "fixture-session-secret",
    AUTH_LOCAL_FILE_STAGING_OR_PRODUCTION_ACK: "true",
    AUTH_LOCAL_RECOVERY_DEV_OUTPUT: "",
    AUTH_LOCAL_EMAIL_CONFIRMATION: ""
  };
  await assert.rejects(
    () => createStartedApp({ env: production }),
    (error) => String(error.details?.cause?.message || error.message || "") ===
      "Local auth confirms each new account's email address in staging and production, and no " +
        "auth.local.confirmation-sender is installed to email the confirmation links. Install one, set " +
        "AUTH_LOCAL_EMAIL_CONFIRMATION=false " +
        "to let accounts register without confirming their email, or set AUTH_LOCAL_SELF_REGISTRATION=false " +
        "when accounts are only invited."
  );
  const optedOut = await createStartedApp({ env: { ...production, AUTH_LOCAL_EMAIL_CONFIRMATION: "false" } });
  assert.equal(optedOut.authService.getCapabilities().features.emailConfirmation, false);
});

// Confirmation guards self-registration, so an app whose accounts are only invited (or made by the first account)
// starts in production without a confirmation sender: anyone else's registration is refused.
test("with AUTH_LOCAL_SELF_REGISTRATION=false, production starts without a confirmation sender and only invitations register", async (t) => {
  const app = await createStartedApp({
    env: {
      APP_ENV: "production", NODE_ENV: "production",
      AUTH_LOCAL_SESSION_SECRET: "fixture-session-secret",
      AUTH_LOCAL_FILE_STAGING_OR_PRODUCTION_ACK: "true",
      AUTH_LOCAL_RECOVERY_DEV_OUTPUT: "",
      AUTH_LOCAL_EMAIL_CONFIRMATION: "",
      AUTH_LOCAL_SELF_REGISTRATION: "false"
    },
    invitationContextResolver: {
      async resolveInvitationContext({ token, email }) {
        return token === "invite-for-bea" && email === "bea@example.com" ? { token, source: "test-invite" } : null;
      }
    }
  });
  t.after(() => removeStartedApp(app));
  assert.equal(app.authService.getCapabilities().features.emailConfirmation, false);
  // Until the first account exists, its registration is offered; then only an invited person's.
  const password = () => app.authService.getCapabilities().features.password;
  assert.deepEqual([password().register, password().selfRegister], [true, true]);
  // The first account registers with its setup code.
  const owner = await app.authService.register({
    email: "owner@example.com",
    password: "correct horse battery staple",
    setupCode: await firstAccountSetupCode(app.storeDir)
  });
  assert.equal(owner.actor.email, "owner@example.com");
  assert.deepEqual([password().register, password().selfRegister], [true, false]);
  const closed = { status: 403, code: "auth.local.register.closed" };
  await assert.rejects(() => app.authService.register({ email: "eve@example.com", password: "correct horse battery staple" }), closed);
  await assert.rejects(() => app.authService.register({
    email: "eve@example.com",
    password: "correct horse battery staple",
    invitation: { token: "invite-for-bea" }
  }), closed);
  const invited = await app.authService.register({
    email: "bea@example.com",
    password: "correct horse battery staple",
    invitation: { token: "invite-for-bea" }
  });
  assert.equal(invited.actor.email, "bea@example.com");
  assert.equal(invited.requiresEmailConfirmation, false);
});

test("in development with AUTH_LOCAL_SELF_REGISTRATION=false, the first account's registration is offered until it exists", async (t) => {
  const app = await createStartedApp({ env: { AUTH_LOCAL_SELF_REGISTRATION: "false", AUTH_LOCAL_EMAIL_CONFIRMATION: "false" } });
  t.after(() => removeStartedApp(app));
  const password = () => app.authService.getCapabilities().features.password;
  assert.equal(password().selfRegister, true);
  assert.equal(app.authService.getCapabilities().features.firstAccountSetupCode, false, "development needs no setup code");
  await app.authService.register({ email: "owner@example.com", password: "correct horse battery staple" });
  assert.equal(password().selfRegister, false);
  await assert.rejects(
    () => app.authService.register({ email: "eve@example.com", password: "correct horse battery staple" }),
    { status: 403, code: "auth.local.register.closed" }
  );
  // With self-registration on (the default), anyone may register.
  const open = await createStartedApp({ env: { AUTH_LOCAL_EMAIL_CONFIRMATION: "false" } });
  t.after(() => removeStartedApp(open));
  assert.equal(open.authService.getCapabilities().features.password.selfRegister, true);
});

test("the confirmation sender emails the link, which is never returned or logged, and the register hook runs on confirming", async (t) => {
  const messages = [];
  const logs = [];
  const hooked = [];
  const app = await createStartedApp({
    env: {
      APP_ENV: "production", NODE_ENV: "production",
      AUTH_LOCAL_SESSION_SECRET: "fixture-session-secret",
      AUTH_LOCAL_FILE_STAGING_OR_PRODUCTION_ACK: "true",
      AUTH_LOCAL_RECOVERY_DEV_OUTPUT: "",
      AUTH_LOCAL_EMAIL_CONFIRMATION: "",
      APP_PUBLIC_URL: "https://app.example.test"
    },
    confirmationSender: async (message) => { messages.push(message); },
    logger: { info: (...args) => logs.push(args), warn() {}, error() {}, debug() {} },
    configureExtensions(extensions, runtimeLogger) {
      extensions.registerServiceDecorator(createLocalAuthRegisterHookDecorator({
        logger: runtimeLogger,
        hook: { hookId: "welcome", blocking: true, async handle({ actor }) { hooked.push(actor.email); } }
      }));
    }
  });
  t.after(() => removeStartedApp(app));
  const features = app.authService.getCapabilities().features;
  assert.deepEqual([features.emailConfirmation, features.emailConfirmationCode], [true, true]);

  // The first account, admitted by its setup code, needs no link: it registers, and the hook runs, at once.
  const owner = await app.authService.register({
    email: "owner@example.com",
    password: "correct horse battery staple",
    setupCode: await firstAccountSetupCode(app.storeDir)
  });
  assert.equal(owner.requiresEmailConfirmation, false);
  assert.deepEqual(hooked, ["owner@example.com"]);
  assert.equal(messages.length, 0);

  const registered = await app.authService.register({
    email: "mail@example.com",
    password: "correct horse battery staple"
  });
  assert.equal(registered.requiresEmailConfirmation, true);
  assert.equal(registered.session, null);
  assert.equal(Object.hasOwn(registered, "confirmationUrl"), false);
  assert.deepEqual(hooked, ["owner@example.com"]);
  assert.equal(messages.length, 1);
  assert.equal(messages[0].email, "mail@example.com");
  const link = new URL(messages[0].confirmationUrl);
  assert.equal(`${link.origin}${link.pathname}`, "https://app.example.test/auth/login");
  assert.equal(JSON.stringify(logs).includes(link.searchParams.get("confirmation_token")), false);

  // The link's code alone is refused: confirming takes the registration's password too.
  await assert.rejects(
    app.actionExecutor.execute({
      actionId: "auth.register.confirm",
      input: { token: link.searchParams.get("confirmation_token") },
      context: { channel: "internal" }
    }),
    (error) => error.code === "ACTION_VALIDATION_FAILED" && Object.keys(error.details.fieldErrors).join() === "password"
  );
  assert.deepEqual(hooked, ["owner@example.com"]);
  const confirmed = await app.actionExecutor.execute({
    actionId: "auth.register.confirm",
    input: { token: link.searchParams.get("confirmation_token"), password: "correct horse battery staple" },
    context: { channel: "internal" }
  });
  assert.equal(confirmed.actor.email, "mail@example.com");
  assert.ok(confirmed.session.access_token);
  assert.deepEqual(hooked, ["owner@example.com", "mail@example.com"]);
});

const CONFIRMATION_PASSWORD = "correct horse battery staple";
// Where an installed confirmation sender's emails go, by environment: production sends each to its address, staging
// only to STAGING_EMAIL_TO, test logs it. A staging or production app's first account registers with its setup code.
const CONFIRMATION_ENVIRONMENTS = Object.freeze([
  Object.freeze({ name: "production", env: PRODUCTION, sendsTo: (email) => [email, ""] }),
  Object.freeze({ name: "staging", env: { ...STAGING, STAGING_EMAIL_TO: "qa@example.test" }, sendsTo: (email) => ["qa@example.test", email] }),
  Object.freeze({ name: "test", env: {}, sendsTo: null })
]);

// The first account of a staging or production app, which registers with the setup code its server logged.
async function registerFirstAccount(app, name) {
  if (name === "test") return [];
  await app.authService.register({ email: "owner@example.com", password: CONFIRMATION_PASSWORD, setupCode: await firstAccountSetupCode(app.storeDir) });
  return ["owner@example.com"];
}

// A logger that keeps what local auth logs and warns.
function recordingLogger() {
  const infos = [];
  const warnings = [];
  return {
    infos,
    warnings,
    logger: {
      info: (details, message) => infos.push({ details, message }),
      warn: (details, message) => warnings.push({ details, message }),
      error() {},
      debug() {}
    }
  };
}

// The emails logged instead of sent, by recipient.
function loggedEmails(infos) {
  return infos
    .filter(({ details, message }) => details?.kind === "email" && message.includes("was logged, not sent"))
    .map(({ details }) => details.to);
}

// An app that confirms registrations at once while its email isn't set up says so, for each registration, through
// auth.local.confirmation-mode. The mode sends nothing, so it applies in every environment.
test("a registration the app's confirmation mode confirms without a link signs in at once, in every environment", async (t) => {
  for (const { name, env } of CONFIRMATION_ENVIRONMENTS) {
    await t.test(name, async () => {
      const sent = [];
      const asked = [];
      const hooked = [];
      const { infos, logger } = recordingLogger();
      const app = await createStartedApp({
        env: { ...env, AUTH_LOCAL_EMAIL_CONFIRMATION: "" },
        confirmationSender: async (message) => { sent.push(message.email); },
        confirmationMode: async ({ email }) => {
          asked.push(email);
          return "without-link";
        },
        logger,
        configureExtensions(extensions, runtimeLogger) {
          extensions.registerServiceDecorator(createLocalAuthRegisterHookDecorator({
            logger: runtimeLogger,
            hook: { hookId: "welcome", blocking: true, async handle({ actor }) { hooked.push(actor.email); } }
          }));
        }
      });
      const owners = await registerFirstAccount(app, name);
      const registered = await app.authService.register({ email: "Ada@example.com", password: CONFIRMATION_PASSWORD });
      assert.equal(registered.requiresEmailConfirmation, false);
      assert.equal(registered.actor.email, "ada@example.com");
      assert.ok(registered.session.access_token);
      assert.deepEqual(asked, ["ada@example.com"]);
      assert.deepEqual(hooked, [...owners, "ada@example.com"]);
      assert.deepEqual(sent, [], "nothing sent");
      assert.deepEqual(loggedEmails(infos), [], "nothing logged");
      const signedIn = await app.authService.login({ email: "ada@example.com", password: CONFIRMATION_PASSWORD });
      assert.equal(signedIn.actor.email, "ada@example.com");
    });
  }
});

test("without a confirmation mode a registration waits for its link, which production sends, staging sends to STAGING_EMAIL_TO and test logs", async (t) => {
  for (const { name, env, sendsTo } of CONFIRMATION_ENVIRONMENTS) {
    await t.test(name, async () => {
      const sent = [];
      const { infos, logger } = recordingLogger();
      const app = await createStartedApp({
        env: { ...env, AUTH_LOCAL_EMAIL_CONFIRMATION: "" },
        confirmationSender: async (message) => { sent.push([message.email, message.originalEmail]); },
        logger
      });
      await registerFirstAccount(app, name);
      const registered = await app.authService.register({ email: "bea@example.com", password: CONFIRMATION_PASSWORD });
      assert.equal(registered.requiresEmailConfirmation, true);
      assert.equal(registered.session, null);
      assert.equal(Object.hasOwn(registered, "confirmationUrl"), false);
      await assert.rejects(
        app.authService.login({ email: "bea@example.com", password: CONFIRMATION_PASSWORD }),
        { status: 403, code: "auth.login.emailUnconfirmed" }
      );
      assert.deepEqual(sent, sendsTo ? [sendsTo("bea@example.com")] : []);
      assert.deepEqual(loggedEmails(infos), sendsTo ? [] : ["bea@example.com"]);
    });
  }
});

test("development and test never send through the app's sender, whatever its confirmation mode answers", async () => {
  for (const APP_ENV of ["development", "test"]) {
    const sent = [];
    let emailSetUp = true;
    const { infos, logger } = recordingLogger();
    const app = await createStartedApp({
      env: { APP_ENV, AUTH_LOCAL_EMAIL_CONFIRMATION: "" },
      // A sender that sends real email: development and test never call it.
      confirmationSender: async (message) => { sent.push(message.email); },
      confirmationMode: async () => (emailSetUp ? "link" : "without-link"),
      logger
    });
    const linked = await app.authService.register({ email: "cy@example.com", password: CONFIRMATION_PASSWORD });
    assert.equal(linked.requiresEmailConfirmation, true);
    emailSetUp = false;
    const atOnce = await app.authService.register({ email: "dee@example.com", password: CONFIRMATION_PASSWORD });
    assert.equal(atOnce.requiresEmailConfirmation, false);
    assert.deepEqual(sent, [], `${APP_ENV}: the app's sender never ran`);
    assert.deepEqual(loggedEmails(infos), ["cy@example.com"], APP_ENV);
  }
});

test("only the exact answer \"without-link\" confirms without a link, and a confirmation mode never stands in for a sender", async () => {
  const notWithoutLink = [true, "WITHOUT-LINK", "without link", "", undefined, null, 1, { mode: "without-link" }, ["without-link"]];
  let answer = "link";
  const { warnings, logger } = recordingLogger();
  const app = await createStartedApp({
    env: { AUTH_LOCAL_EMAIL_CONFIRMATION: "" },
    confirmationSender: async () => {},
    confirmationMode: async () => answer,
    logger
  });
  const linked = await app.authService.register({ email: "link@example.com", password: CONFIRMATION_PASSWORD });
  assert.equal(linked.requiresEmailConfirmation, true);
  assert.deepEqual(warnings, []);
  for (const [index, each] of notWithoutLink.entries()) {
    answer = each;
    const registered = await app.authService.register({ email: `user${index}@example.com`, password: CONFIRMATION_PASSWORD });
    assert.equal(registered.requiresEmailConfirmation, true, `answer ${index}`);
  }
  assert.equal(warnings.length, notWithoutLink.length);
  assert.ok(warnings.every(({ message }) => message.includes("auth.local.confirmation-mode")));

  // In production a confirmation mode leaves the sender required, as without one.
  await assert.rejects(
    () => createStartedApp({
      env: {
        APP_ENV: "production", NODE_ENV: "production",
        AUTH_LOCAL_SESSION_SECRET: "fixture-session-secret",
        AUTH_LOCAL_FILE_STAGING_OR_PRODUCTION_ACK: "true",
        AUTH_LOCAL_RECOVERY_DEV_OUTPUT: "",
        AUTH_LOCAL_EMAIL_CONFIRMATION: ""
      },
      confirmationMode: async () => "without-link"
    }),
    (error) => String(error.details?.cause?.message || error.message || "").includes("no auth.local.confirmation-sender")
  );
});
